import {eligibleEdit} from './edit-scope.mjs';
import { posix } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { hash, requireThat } from './queue.mjs';
import {valid} from './preferences.mjs';
import { safeText } from './privacy.mjs';

const token = s=>typeof s==='string' && /^[a-f0-9]{32}$/.test(s);
const exact = (obj,keys)=>obj && typeof obj==='object' && !Array.isArray(obj) &&
  Object.keys(obj).length===keys.length && keys.every(k=>Object.hasOwn(obj,k));
const outcomes = ['allowed-once','rejected','cancelled','unavailable','unconfirmed'];
const hidden = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/u;
export const approvalWindow = 300000;
export const extendedApprovalWindow = 900000;
// Starts on first delivery, never on submission or an idempotent poll.
const receiptWindow = 60000;
const due = row=>row.receiptDeadline??row.deadline;
export const approvalVersion = 1;
export const detailLimit=96*1024, partSize=12*1024;
const hiddenReasons=['unverified','oversize','protected','invalid'];

// Project the same receipt in both the inbox and the task view. Cancellation
// closes a callback, but is not a receipt from the device or proof of execution.
const receiptColumns=`a.job,a.step,a.target,a.opened,a.ended,a.outcome,a.deadline,a.decision,
  a.grant_activated,a.receipt_deadline,a.late_at,a.late_outcome,
  a.ended_by,a.conflict_at,a.second_outcome,j.updated AS job_updated,j.state AS job_state,
  j.step AS job_step,j.target AS job_target`;
function receipt(r) {
  const {decision}=r,outcome=r.late_outcome??r.outcome;
  const receiptExpired=r.ended_by==='receipt-timeout';
  const expired=receiptExpired || r.ended_by==='timeout' ||
    r.deadline!==null && r.ended>=r.deadline && ['rejected','unconfirmed'].includes(outcome);
  const nearDeadline=!expired && outcome==='rejected' &&
    Math.abs(r.ended-(r.deadline??(r.opened+approvalWindow)))<=2000;
  const result={outcome,decision,expired,nearDeadline};
  if (r.grant_activated!=null) result.grantActivated=!!r.grant_activated;
  if (r.receipt_deadline!=null) result.receiptDeadline=r.receipt_deadline;
  if (receiptExpired) result.receiptExpired=true;
  if (r.late_at!=null) result.lateAt=r.late_at;
  if (r.conflict_at!=null) return {...result,conflictAt:r.conflict_at,firstOutcome:outcome,
    secondOutcome:r.second_outcome,outcome:'unconfirmed'};
  if (outcome==='unconfirmed' && decision===null && !expired && r.job_state==='cancelled' &&
      r.job_step===r.step && r.job_target===r.target && r.opened<=r.job_updated && r.job_updated<=r.ended) {
    // Legacy hosts also left decision NULL for an explicit one-shot choice.
    // Do not infer that no one approved it, even if the times line up.
    if (r.ended_by==='cancelled') result.closure='cancelled-before-decision';
    else if (r.ended_by===null) result.closure='cancelled-legacy';
  }
  return result;
}

// Display the entire operation or withhold it. Never authorize a shortened preview.
export function displayable(tool,args,limit=3000) {
  if (typeof tool!=='string' || !/^[\w./:-]{1,96}$/.test(tool) || !safeText(tool) ||
      typeof args!=='string' || !args || Buffer.byteLength(args)>Math.min(detailLimit,limit) ||
      hidden.test(args.replace(/[\r\n\t]/g,''))) return false;
  try {
    const obj=JSON.parse(args);
    if (!obj || typeof obj!=='object' || Array.isArray(obj)) return false;
    const text=JSON.stringify(obj);
    const denied=/(?:password|passwd|credential|secret|token|authorization|api[._ -]?key|private[._ -]?key|cookie|\.env\b|\.ssh\b|密钥|密码|令牌)/i;
    // Inspect the decoded values too, including Unicode escapes in JSON strings.
    const check=value=>{
      if (typeof value==='string') return !hidden.test(value.replace(/[\r\n\t]/g,'')) &&
        !denied.test(value) && safeText(value);
      if (value && typeof value==='object') return Object.entries(value).every(([k,v])=>check(k)&&check(v));
      return typeof value!=='number'||Number.isFinite(value);
    };
    return check(obj) && !denied.test(tool+' '+args) && safeText(args) && safeText(text);
  } catch { return false; }
}

// One volatile channel per running step. Only non-executable metadata survives restart.
// No tool data, RPC identifiers or executable permission is written to the database.
export function approvalHub(q,{notify,ready,retryMs=1200}) {
  const lanes=new Map();
  let closed=false;
  q.db.exec(`CREATE TABLE IF NOT EXISTS approval_log (
    key TEXT PRIMARY KEY, job TEXT NOT NULL, step INTEGER NOT NULL, started INTEGER NOT NULL,
    opened INTEGER NOT NULL, ended INTEGER, outcome TEXT, finished INTEGER);
    CREATE INDEX IF NOT EXISTS approvals_step ON approval_log(job,step,opened);
    CREATE INDEX IF NOT EXISTS approvals_recent ON approval_log(ended);`);
  // Nullable additions keep a rollback to an older host readable and writable.
  q.tx(()=>{
    const names=new Set(q.db.prepare('PRAGMA table_info(approval_log)').all().map(c=>c.name));
    for (const [name,type] of [['target','TEXT'],['deadline','INTEGER'],['reminder','TEXT'],['decision','TEXT'],
      ['conflict_at','INTEGER'],['second_outcome','TEXT'],['ended_by','TEXT'],
      ['grant_activated','INTEGER'],['receipt_deadline','INTEGER'],['late_at','INTEGER'],['late_outcome','TEXT']])
      if (!names.has(name)) q.db.exec('ALTER TABLE approval_log ADD COLUMN '+name+' '+type);
    // Never infer an old device from the current owner of a transferred step.
    q.run(`UPDATE approval_log SET target=(SELECT target FROM jobs WHERE id=job AND jobs.step=approval_log.step)
      WHERE target IS NULL`);
    // Recovery closes the step clock now, but a callback may have stopped
    // pausing it earlier. Older rows can lack both deadlines.
    const now=q.now();
    q.run(`UPDATE approval_log SET
      ended=min(?,coalesce(receipt_deadline,deadline,?)),outcome='unconfirmed',
      ended_by=CASE WHEN receipt_deadline<=? THEN 'receipt-timeout'
                    WHEN deadline<=? THEN 'timeout' ELSE 'restart' END
      WHERE ended IS NULL`,now,now,now,now);
    q.run('UPDATE approval_log SET finished=? WHERE finished IS NULL',now);
  });
  // Only verified live approvals may borrow wall time. On the last receipt
  // return unused time before a handoff can inherit the deadline.
  function reschedule(lane,now) {
    if (!lane.reserve) return;
    // A callback kept solely to answer a final poll no longer pauses work.
    const waiting=[...lane.pending.values()].filter(row=>!row.expired);
    if (!waiting.length && lane.waitStart!==undefined) {
      lane.base=Math.min(lane.expires,lane.base+Math.max(0,now-lane.waitStart));
      lane.waitStart=undefined;
    }
    if (waiting.length && lane.waitStart===undefined) lane.waitStart=now;
    const latest=Math.max(now,...waiting.map(due));
    const credit=waiting.length ? Math.max(0,latest-lane.waitStart) : 0;
    const expires=Math.min(lane.expires,lane.base+credit);
    q.run("UPDATE jobs SET expires=? WHERE id=? AND step=? AND state='running' AND expires>?",
      expires,lane.id,lane.step,now);
    // A lost approval/end can race a terminal handoff. Do not transfer unused
    // reservation into the next step's execution allowance.
    if (!lane.pending.size) q.run("UPDATE jobs SET expires=min(expires,?) WHERE id=? AND step=? AND state='queued'",
      expires,lane.id,lane.step+1);
  }
  // A task grant belongs only to this in-memory execution lane. The signed
  // receiver still consumes one decision for one native DSH callback.
  function recordDecision(row,decision) {
    // Log the source before acknowledging a decision. No executable
    // permission, tool data or callback identifiers are persisted.
    requireThat(q.run('UPDATE approval_log SET decision=?,grant_activated=? WHERE key=? AND ended IS NULL AND decision IS NULL',
      decision,['step','task'].includes(decision)?0:null,row.key)===1);
  }
  const awaitingProtection=lane=>lane.grant?.scope==='full' &&
    [...lane.pending.values()].some(r=>r.reason==='protected');
  function automatic(row) {
    const {grant}=row.lane;
    if (!row.choice && row.reason && !row.tool) {
      recordDecision(row,'blocked-'+row.reason);
      row.choice='rejected';
      // A protected request is refused in isolation only under persistent
      // Full Access. Hold other automatic decisions until its device receipt.
      if (row.reason!=='protected' || grant?.scope!=='full') revoke(row.lane,'rejected');
      return;
    }
    if (!row.choice && row.tool && grant?.active && !awaitingProtection(row.lane) &&
        (grant.scope==='step' || grant.scope==='full' ||
          row.editRoot && row.editRoot===grant.editRoot)) {
      row.choice='allowed-once';
      row.decision=grant.scope==='full'?'full':'auto';
      row.grantKey=grant.key;
    }
  }
  function revoke(lane,reason='revoked') {
    if (!lane.grant) return;
    lane.grant=null;
    lane.reason=reason;
    // Never repeat a positive automatic answer after withdrawal. An answer
    // that the device already received cannot be recalled.
    for (const row of lane.pending.values())
      if (row.decision==='auto'||row.decision==='full') row.choice='rejected';
  }
  function settle(row,outcome,at=q.now(),source='device') {
    if (!row.pending.has(row.key)) return;
    const {lane}=row, grant=lane.grant;
    const activate=grant?.origin===row.key && row.delivered && outcome==='allowed-once' && at<due(row);
    const written=q.run(`UPDATE approval_log SET ended=?,outcome=?,ended_by=?,
      grant_activated=coalesce(?,grant_activated) WHERE key=? AND ended IS NULL`,
      at,outcome,source,activate?1:null,row.key);
    // A replacement host may already have closed this row during recovery.
    if (!written) {
      requireThat(lanes.get(lane.id)!==lane);
      row.pending.delete(row.key);
      return;
    }
    row.pending.delete(row.key);
    // A timeout is not a device report. Keep the first late observation
    // separate without reopening this callback or acting on its outcome.
    row.retired.set(row.key,source==='receipt-timeout'||source==='timeout'?null:outcome);
    if (grant) {
      if (source==='receipt-timeout') revoke(lane,'receipt-timeout');
      else if (at>=row.deadline) revoke(lane,'expired');
      else if (row.reason==='protected' && grant.scope==='full') {
        if (source!=='device' || !row.delivered || outcome!=='rejected') revoke(lane,'unconfirmed');
      }
      else if (outcome!=='allowed-once') revoke(lane,outcome);
      else if (grant.origin===row.key) {
        // An independent Desktop response must not activate a queued grant
        // before the receiver even fetched the owner's decision.
        if (activate) {
          grant.active=true;
          // A parallel request can still be between polls. Mark its decision
          // now to suppress reminders, but delivery still requires a poll.
          for (const r of lane.pending.values()) if (at<r.deadline) automatic(r);
        }
        else revoke(lane,'unconfirmed');
      } else if (row.delivered && ['auto','full'].includes(row.decision) && row.grantKey===grant.key) grant.confirmed++;
    }
    reschedule(row.lane,at);
  }
  function stop(lane) {
    if (!lane || lanes.get(lane.id)!==lane || !lanes.delete(lane.id)) return;
    lane.uploads.clear();
    revoke(lane);
    const cancelled=lane.pending.size && q.one(`SELECT 1 FROM jobs
      WHERE id=? AND step=? AND target=? AND state='cancelled'`,lane.id,lane.step,lane.target);
    // The task may finish or be cancelled before the next sweep. Close
    // already overdue callbacks at their own deadlines in the same order.
    const now=q.now();
    for (const r of [...lane.pending.values()].sort((a,b)=>due(a)-due(b))) {
      const source=now>=due(r)?(r.receiptDeadline!=null?'receipt-timeout':'timeout'):
        cancelled && !r.choice?'cancelled':'stopped';
      settle(r,'unconfirmed',Math.min(now,due(r)),source);
    }
    q.run('UPDATE approval_log SET finished=? WHERE job=? AND step=? AND finished IS NULL',q.now(),lane.id,lane.step);
  }
  function live(lane) {
    if (!lane || lanes.get(lane.id)!==lane) return false;
    const j=q.one("SELECT 1 FROM jobs WHERE id=? AND step=? AND target=? AND diagnostic=0 AND state='running' AND expires>?",
      lane.id,lane.step,lane.target,q.now());
    if (!j) stop(lane);
    return !!j;
  }
  function refresh(row,now) {
    if (row.receiptDeadline!=null && now>=row.receiptDeadline)
      return settle(row,'unconfirmed',row.receiptDeadline,'receipt-timeout');
    if (now>=row.deadline) {
      if (!row.expired) {
        revoke(row.lane,'expired');
        row.choice='rejected';
        row.expired=true;
        reschedule(row.lane,row.deadline);
      }
      if (now>=row.deadline+15000) settle(row,'unconfirmed',row.deadline,'timeout');
    }
  }
  function refreshLane(lane,now) {
    // Settle in time order so a delayed sweep releases the right amount
    // of reserved execution time even with overlapping callbacks.
    for (const row of [...lane.pending.values()].sort((a,b)=>due(a)-due(b))) refresh(row,now);
  }
  function sweep() {
    for (const lane of lanes.values()) if (live(lane)) {
      for (const [key,item] of lane.uploads) if (item.until<=q.now()) lane.uploads.delete(key);
      refreshLane(lane,q.now());
    }
    q.run('DELETE FROM approval_log WHERE job NOT IN (SELECT id FROM jobs)');
  }
  async function remind(lane,row) {
    const {id:job,target,pending}=lane;
    const {key,deadline}=row;
    const id=hash('approval:'+key).slice(0,32);
    // A parallel call can arrive just before the initial receipt.
    if (row.tool && lane.grant && (!lane.grant.active || awaitingProtection(lane)))
      await delay(6000,undefined,{ref:false}); // One poll plus the receipt retry budget.
    const needed=()=>!closed && pending.has(key) && !row.choice && ready() && live(lane) && q.now()<deadline;
    function record(status) {
      // A cancelled retry or a failed second attempt cannot disprove delivery.
      if (closed || status==='skipped' && row.reminder ||
          row.reminder==='unconfirmed' && status!=='sent') return;
      row.reminder=status;
      q.run('UPDATE approval_log SET reminder=? WHERE key=?',status,key);
    }
    // Same provider UUID on a single transport retry. Never queue another prompt
    // for an accepted, expired or already answered request.
    for (let i=0; i<2; i++) {
      if (i) await delay(q.options().reminderRetrySeconds*1000||retryMs,undefined,{ref:false});
      if (!needed()) {
        if (!pending.has(key) || row.choice || q.now()>=deadline) record('skipped');
        return;
      }
      let status;
      try {
        const receipt=await notify({id,target,job,deadline,needed,
          signal:AbortSignal.timeout(Math.max(1,Math.min(9000,deadline-q.now())))});
        status=receipt?'sent':'unconfirmed';
      } catch (err) {
        status=['skipped','unconfirmed'].includes(err?.reminder)?err.reminder:'failed';
      }
      if (closed) return;
      record(status);
      if (status==='sent' || status==='skipped') return;
    }
    console.warn('[room] approval reminder unconfirmed');
  }
  function exchange(lane,data) {
    requireThat(ready() && live(lane) && token(data?.key));
    const {key}=data, now=q.now(), {pending,id,step,target,uploads}=lane;
    // Only a negotiated, signed Mac request may describe an edit scope.
    let kind=data.kind;
    const editRoot=data.editRoot;
    if(Object.hasOwn(data,'editRoot')){
      requireThat(lane.tiered && (kind==='open'||kind==='details') &&
        ['write','edit'].includes(data.tool) && typeof editRoot==='string' && editRoot!=='/' &&
        posix.isAbsolute(editRoot) && posix.resolve(editRoot)===editRoot &&
        displayable('workspace',JSON.stringify({workspace:editRoot}),1024));
      const {editRoot:_,...rest}=data;
      data=rest;
    }
    if (kind==='end') requireThat(exact(data,['kind','key','outcome']) && outcomes.includes(data.outcome));
    refreshLane(lane,now);
    // A poll may still fetch a refusal during the grace period. The first
    // actual report is late whether it arrives before or after the sweep.
    const ending=kind==='end' && pending.get(key);
    if (ending?.expired) settle(ending,'unconfirmed',ending.deadline,'timeout');
    if (lane.retired.has(key)) {
      if (kind==='end' && lane.retired.get(key)===null) {
        q.run(`UPDATE approval_log SET late_at=?,late_outcome=?
          WHERE key=? AND job=? AND step=? AND late_at IS NULL`,now,data.outcome,key,id,step);
        lane.retired.set(key,data.outcome);
      }
      if (kind==='end' && lane.retired.get(key)!==data.outcome) {
        // Never replace the first receipt, count a second one, or allow a
        // conflicting report to switch automatic approval back on.
        lane.conflict=true;
        revoke(lane);
        q.run(`UPDATE approval_log SET conflict_at=?,second_outcome=?
          WHERE key=? AND job=? AND step=? AND conflict_at IS NULL`,now,data.outcome,key,id,step);
        return {key,closed:true,conflict:true};
      }
      return {key,closed:true};
    }
    let row=pending.get(key);
    // Each signed message stays below 24 kB. No approval exists until the
    // entire byte sequence, its binding and the decoded JSON have been checked.
    if (kind==='part') {
      const {index,total,digest,chunk}=data;
      requireThat(exact(data,['kind','key','index','total','digest','chunk']) &&
        !row && typeof digest==='string' && /^[a-f0-9]{64}$/.test(digest) &&
        Number.isInteger(total) && total>=1 && total<=detailLimit/partSize &&
        Number.isInteger(index) && index>=0 && index<total && typeof chunk==='string' &&
        chunk.length>0 && chunk.length<=partSize*4/3);
      const bytes=Buffer.from(chunk,'base64');
      requireThat(bytes.toString('base64')===chunk && (index===total-1 || bytes.length===partSize));
      const item=uploads.get(key)??{total,digest,parts:[],until:now+60000};
      requireThat(item.total===total && item.digest===digest && now<item.until &&
        (uploads.has(key)||uploads.size+pending.size<8));
      if (index===item.parts.length) item.parts.push(bytes);
      else requireThat(item.parts[index]?.equals(bytes));
      uploads.set(key,item);
      return {key,index};
    }
    let digest;
    if (kind==='details') {
      requireThat(exact(data,['kind','key','deadline','tool','digest']));
      digest=data.digest;
      const item=uploads.get(key);
      requireThat(typeof digest==='string' && (row?row.digest===digest:
        item && item.digest===digest && item.until>now && item.parts.length===item.total));
      const args=row?row.args:new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(item.parts));
      requireThat(hash(JSON.stringify([key,data.deadline,data.tool,args,...(editRoot?[editRoot]:[])]))===digest);
      data={kind:'open',key,deadline:data.deadline,tool:data.tool,args};
      kind='open';
    }
    if (kind==='open') {
      const reason=data.reason;
      requireThat((digest || !uploads.has(key)) &&
        (exact(data,['kind','key','deadline','tool','args']) ||
         (exact(data,['kind','key','deadline','tool','args','reason']) &&
          data.tool===null && data.args===null && hiddenReasons.includes(reason))) &&
        Number.isSafeInteger(data.deadline) && data.deadline<=lane.expires &&
        data.deadline<=now+lane.windowMs+60000 && data.deadline>now &&
        (data.tool===null && data.args===null || displayable(data.tool,data.args,digest?detailLimit:3000)));
      if (!row) {
        requireThat(pending.size<8);
        if(editRoot)requireThat(eligibleEdit(editRoot,data.tool,JSON.parse(data.args)));
        const waitLimit=lane.reserve ? (lane.waitStart??now)+lane.expires-lane.base : lane.expires;
        const deadline=Math.min(data.deadline,now+lane.windowMs,waitLimit);
        if (deadline<=now) return {key,closed:true};
        q.run('INSERT INTO approval_log(key,job,step,started,opened,target,deadline) VALUES(?,?,?,?,?,?,?)',
          key,id,step,lane.started,now,target,deadline);
        uploads.delete(key);
        row={...data,digest,editRoot,requested:data.deadline,deadline,
          lane,pending,retired:lane.retired,opened:now};
        pending.set(key,row);
        reschedule(lane,now);
        if (notify) void Promise.resolve().then(()=>remind(lane,row))
          .catch(()=>console.warn('[room] approval reminder unconfirmed'));
      }
      requireThat(row.editRoot===editRoot && row.digest===digest && row.reason===reason && row.tool===data.tool && row.args===data.args && row.requested===data.deadline);
    } else if (kind==='end') {
      uploads.delete(key);
      if (row) settle(row,data.outcome,now);
      else lane.retired.set(key,data.outcome);
      return {key,closed:true};
    } else requireThat(kind==='poll' && exact(data,['kind','key']));
    if (!row) return {key,closed:true};
    refresh(row,now);
    if (!pending.has(key)) return {key,closed:true};
    automatic(row);
    if (row.choice && !row.expired && !row.delivered) {
      // A grant may preselect a parallel operation solely to suppress a
      // reminder. Don't attribute a local response to an unpolled grant.
      const until=Math.min(now+receiptWindow,row.deadline);
      q.tx(()=>{
        if (row.choice==='allowed-once' && (row.decision==='auto'||row.decision==='full')) recordDecision(row,row.decision);
        requireThat(q.run('UPDATE approval_log SET receipt_deadline=? WHERE key=? AND ended IS NULL',until,key)===1);
      });
      row.receiptDeadline=until;
      row.delivered=true;
      reschedule(lane,now);
    }
    row.last=now;
    return {key,deadline:row.deadline,choice:row.choice||null};
  }
  function stepPolicy(lane) {
    return {job:lane.id,step:lane.step,target:lane.target,mode:lane.mode,routine:lane.routine,...(lane.native?{native:true}:{}),
      grant:lane.grant?.scope??null,active:!!lane.grant?.active,reason:lane.conflict?'conflict':lane.reason};
  }
  function start(job,windowMs=approvalWindow,reserve=0,tiered=false,policy=null) {
    const {target,id,step,expires}=job;
    requireThat(reserve===0 ? windowMs===approvalWindow || (target==='mac' && windowMs===extendedApprovalWindow) :
      valid('approvalMinutes',windowMs/60000) && valid('waitWindows',reserve/windowMs));
    stop(lanes.get(id));
    const lane={id,step,target,goal:job.goal,base:expires,expires:expires+reserve,reserve,windowMs,started:q.now(),pending:new Map(),uploads:new Map(),retired:new Map(),tiered:tiered===true&&target==='mac',lease:randomUUID().replaceAll('-','')};
    lane.mode=policy?.requested??policy?.mode??'auto';
    lane.native=policy?.native===true;
    lane.routine=lane.native?null:policy?.routine??null;
    lane.reason=policy?.reason??null;
    // An owner opt-in never promotes a queued or running job retroactively.
    if (target==='mac' && policy?.mode==='full' && policy.device &&
        policy.since>0 && (policy.eligible===true || job.created>policy.since) && job.goal) {
      lane.grant={scope:'full',key:randomUUID().replaceAll('-',''),active:true,confirmed:0};
    }
    lanes.set(id,lane);
    return {lease:lane.lease,policy:()=>stepPolicy(lane),exchange:data=>live(lane)&&ready()?exchange(lane,data):{key:data.key,closed:true},
      close:()=>{if(lanes.get(id)===lane)stop(lane)}};
  }
  function device(data) {
    const lane=lanes.get(data?.id);
    requireThat(exact(data,['id','step','op','protocol','lease','request']) && lane?.target==='mac' && lane.id===data.id &&
      lane.step===data.step && lane.lease===data.lease && data.op==='approval' && data.protocol===3);
    return exchange(lane,data.request);
  }
  function decide(data) {
    requireThat(exact(data,['id','op','value','step','check']) && data.check===true && data.op==='decide' &&
      typeof data.id==='string' && /^[-a-z0-9]{20,64}$/i.test(data.id) &&
      exact(data.value,['job','key','choice']) && token(data.value.key));
    const {job,key,choice}=data.value;
    const lane=[...lanes.values()].find(x=>x.id===job && x.step===data.step);
    requireThat(ready() && live(lane));
    refreshLane(lane,q.now());
    if (choice==='revoke-task') {
      requireThat(lane.grant?.key===key);
      revoke(lane);
      return '已撤销后续授权，已发出的决定无法撤回。';
    }
    const row=lane.pending.get(key), now=q.now();
    requireThat(row && !row.choice && now<row.deadline && now-row.last<15000 &&
      (choice==='rejected' || (['allowed-once','allow-task','allow-step'].includes(choice) && row.tool!==null)));
    if (choice==='allow-task'||choice==='allow-step') {
      const edits=choice==='allow-task';
      requireThat((!edits||row.editRoot) && !lane.grant && !lane.conflict && lane.goal && ![...lane.pending.values()].some(r=>r.choice==='rejected'));
      recordDecision(row,edits?'task':'step');
      lane.grant={key:randomUUID().replaceAll('-',''),origin:key,scope:edits?'edits':'step',editRoot:edits?row.editRoot:undefined,active:false,confirmed:0};
      lane.reason=null;
      row.decision=edits?'task':'step';
      row.choice='allowed-once';
      return '已提交，正在等待原设备确认。';
    }
    recordDecision(row,choice==='rejected'?'reject':'once');
    if (choice==='rejected') revoke(lane,'rejected');
    row.choice=choice;
    return '决定已提交，等待原设备确认。';
  }
  function state(jobs=[]) {
    const approvals=[], now=q.now();
    for (const lane of lanes.values()) if (live(lane)) {
      refreshLane(lane,now);
      for (const r of lane.pending.values()) {
        approvals.push({job:lane.id,step:lane.step,target:lane.target,key:r.key,tool:r.tool,args:r.args,...(r.reason?{reason:r.reason}:{}),
          deadline:due(r),choice:r.choice||null,expired:!!r.expired,connected:now-r.last<15000,
          ...(r.editRoot?{editRoot:r.editRoot}:{}),
          ...(r.tool && !r.choice && !lane.grant && !lane.conflict && lane.goal &&
            ![...lane.pending.values()].some(x=>x.choice==='rejected') ? {stepGoal:lane.goal,...(r.editRoot?{taskGoal:lane.goal}:{})}:{}),
          decision:r.decision??null,reminder:r.reminder||'unknown'});
      }
    }
    // Only the bounded history window. Overlapping approvals suspend a single clock.
    const history=jobs.length?q.db.prepare(`SELECT ${receiptColumns},a.started,a.finished
      FROM approval_log a JOIN jobs j ON j.id=a.job AND j.step=a.step
      WHERE a.job IN (${jobs.map(()=>'?').join(',')}) ORDER BY a.opened,a.rowid`).all(...jobs.map(j=>j.id)):[];
    for (const j of jobs) {
      const rows=history.filter(r=>r.job===j.id);
      if (!rows.length) continue;
      let until=0,waitMs=0,last;
      for (const r of rows) {
        const end=r.ended??Math.min(now,r.deadline??now);
        waitMs+=Math.max(0,end-Math.max(r.opened,until));
        until=Math.max(until,end);
        if (!last || end>=(last.ended??now)) last=r;
      }
      const activeMs=Math.max(0,(last.finished??now)-last.started-waitMs);
      j.approvalTiming={waitMs,activeMs,...receipt(last)};
    }
    return approvals;
  }
  function projectReceipt(r) {
    return {job:r.job,step:r.step,target:r.target,opened:r.opened,ended:r.ended,deadline:r.deadline,reminder:r.reminder,...receipt(r)};
  }
  // Owner only. A task's receipts are not limited by unrelated global activity.
  function historyFor({job,step,target,cursor}){
    requireThat(token(job)&&Number.isSafeInteger(step)&&step>=0&&['mac','server'].includes(target));
    let ended=Number.MAX_SAFE_INTEGER,slot=Number.MAX_SAFE_INTEGER;
    if(cursor!=null){
      requireThat(typeof cursor==='string'&&/^\d{1,16}-\d{1,16}$/.test(cursor));
      [ended,slot]=cursor.split('-').map(Number);
      requireThat(Number.isSafeInteger(ended)&&Number.isSafeInteger(slot));
    }
    const lane=lanes.get(job);
    if (lane?.step===step && lane.target===target && live(lane)) refreshLane(lane,q.now());
    const rows=q.db.prepare(`SELECT ${receiptColumns},a.rowid AS slot,coalesce(a.reminder,'unknown') AS reminder
      FROM approval_log a JOIN jobs j ON j.id=a.job
      WHERE a.job=? AND a.step=? AND a.target=? AND a.ended IS NOT NULL
        AND (a.ended,a.rowid)<(?,?) ORDER BY a.ended DESC,a.rowid DESC LIMIT 41`)
      .all(job,step,target,ended,slot);
    const edge=rows[39];
    return {rows:rows.slice(0,40).map(projectReceipt),next:rows.length>40?edge.ended+'-'+edge.slot:null};
  }
  function history() {
    const taskGrants=[],stepPolicies=[];
    for (const lane of lanes.values()) if (live(lane)) {
      refreshLane(lane,q.now());
      if (lane.target==='mac') stepPolicies.push(stepPolicy(lane));
      if (!lane.grant) continue;
      const {key,active,confirmed}=lane.grant;
      taskGrants.push({job:lane.id,step:lane.step,target:lane.target,goal:lane.goal,scope:lane.grant.scope,editRoot:lane.grant.editRoot,key,active,confirmed});
    }
    // Checking liveness above may have closed a callback. Include that
    // receipt in this snapshot instead of waiting for a second refresh.
    const approvalHistory=q.db.prepare(`SELECT ${receiptColumns},coalesce(a.reminder,'unknown') AS reminder
      FROM approval_log a JOIN jobs j ON j.id=a.job
      WHERE a.ended IS NOT NULL ORDER BY a.ended DESC,a.rowid DESC LIMIT ?`).all(q.options().approvalHistory??24).map(projectReceipt);
    const blockedApprovals=q.db.prepare(`SELECT j.id AS job,j.step,j.target,j.updated
      FROM jobs j JOIN step_reports s ON j.id=s.id AND j.step=s.step
      WHERE j.state='paused' AND s.outcome='needs_approval' ORDER BY j.updated DESC LIMIT 16`).all();
    return {approvalHistory,blockedApprovals,taskGrants,stepPolicies};
  }
  function changeMode(){
    // Removing full access takes effect before the next request. Explicit
    // one-task grants have their own lifetime and revocation control.
    for(const lane of lanes.values()) if (lane.target==='mac') {
      if(lane.grant?.scope==='full')revoke(lane,'changed');
      else if(!lane.grant && !lane.reason)lane.reason='changed';
    }
  }
  return {start,device,decide,state,history,historyFor,sweep,changeMode,close:()=>{closed=true;for(const l of lanes.values())stop(l)}};
}
