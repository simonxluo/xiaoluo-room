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
export const approvalVersion = 1;
export const detailLimit=96*1024, partSize=12*1024;
const hiddenReasons=['unverified','oversize','protected','invalid'];

// Project the same receipt in both the inbox and the task view. Cancellation
// closes a callback, but is not a receipt from the device or proof of execution.
const receiptColumns=`a.job,a.step,a.target,a.opened,a.ended,a.outcome,a.deadline,a.decision,
  a.ended_by,a.conflict_at,a.second_outcome,j.updated AS job_updated,j.state AS job_state,
  j.step AS job_step,j.target AS job_target`;
function receipt(r) {
  const {outcome,decision}=r;
  const expired=r.deadline!==null && r.ended>=r.deadline && ['rejected','unconfirmed'].includes(outcome);
  const nearDeadline=!expired && outcome==='rejected' &&
    Math.abs(r.ended-(r.deadline??(r.opened+approvalWindow)))<=2000;
  const result={outcome,decision,expired,nearDeadline};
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
      ['conflict_at','INTEGER'],['second_outcome','TEXT'],['ended_by','TEXT']])
      if (!names.has(name)) q.db.exec('ALTER TABLE approval_log ADD COLUMN '+name+' '+type);
    // Never infer an old device from the current owner of a transferred step.
    q.run(`UPDATE approval_log SET target=(SELECT target FROM jobs WHERE id=job AND jobs.step=approval_log.step)
      WHERE target IS NULL`);
  });
  const now=q.now();
  q.run("UPDATE approval_log SET ended=?,outcome='unconfirmed',ended_by='restart' WHERE ended IS NULL",now);
  q.run('UPDATE approval_log SET finished=? WHERE finished IS NULL',now);
  // Only verified live approvals may borrow wall time. On the last receipt
  // return unused time before a handoff can inherit the deadline.
  function reschedule(lane,now) {
    if (!lane.reserve) return;
    if (!lane.pending.size && lane.waitStart!==undefined) {
      lane.base=Math.min(lane.expires,lane.base+Math.max(0,now-lane.waitStart));
      lane.waitStart=undefined;
    }
    if (lane.pending.size && lane.waitStart===undefined) lane.waitStart=now;
    const latest=Math.max(now,...[...lane.pending.values()].map(row=>row.deadline));
    const credit=lane.pending.size ? Math.max(0,latest-lane.waitStart) : 0;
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
    requireThat(q.run('UPDATE approval_log SET decision=? WHERE key=? AND ended IS NULL AND decision IS NULL',
      decision,row.key)===1);
  }
  function automatic(row) {
    const {grant}=row.lane;
    if (!row.choice && row.tool && grant?.active &&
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
    q.run('UPDATE approval_log SET ended=?,outcome=?,ended_by=? WHERE key=? AND ended IS NULL',at,outcome,source,row.key);
    row.pending.delete(row.key);
    row.retired.set(row.key,outcome);
    const {lane}=row, grant=lane.grant;
    if (grant) {
      if (outcome!=='allowed-once' || at>=row.deadline) revoke(lane,at>=row.deadline?'expired':outcome);
      else if (grant.origin===row.key) {
        // An independent Desktop response must not activate a queued grant
        // before the receiver even fetched the owner's decision.
        if (row.delivered) {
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
    for (const r of lane.pending.values())
      settle(r,'unconfirmed',q.now(),cancelled && !r.choice?'cancelled':'stopped');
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
    if (now>=row.deadline) {
      if (!row.expired) revoke(row.lane,'expired');
      row.choice='rejected';
      row.expired=true;
      if (now>=row.deadline+15000) settle(row,'unconfirmed',now,'timeout');
    }
  }
  function sweep() {
    for (const lane of lanes.values()) if (live(lane)) {
      for (const [key,item] of lane.uploads) if (item.until<=q.now()) lane.uploads.delete(key);
      for (const row of lane.pending.values()) refresh(row,q.now());
    }
    q.run('DELETE FROM approval_log WHERE job NOT IN (SELECT id FROM jobs)');
  }
  async function remind(lane,row) {
    const {id:job,target,pending}=lane;
    const {key,deadline}=row;
    const id=hash('approval:'+key).slice(0,32);
    // A parallel call can arrive just before the initial receipt.
    if (row.tool && lane.grant && !lane.grant.active)
      await delay(6000,undefined,{ref:false}); // One poll plus the receipt retry budget.
    const needed=()=>!closed && pending.has(key) && !row.choice && ready() && live(lane) && q.now()<deadline;
    // Same provider UUID on a single transport retry. Never queue another prompt
    // for an accepted, expired or already answered request.
    for (let i=0; i<2; i++) {
      if (i) await delay(q.options().reminderRetrySeconds*1000||retryMs,undefined,{ref:false});
      if (!needed()) return;
      let receipt;
      try {
        receipt=await notify({id,target,job,deadline,needed,
          signal:AbortSignal.timeout(Math.max(1,Math.min(9000,deadline-q.now())))});
      } catch { /* a transport failure does not prove that the message was lost */ }
      if (closed) return;
      row.reminder=receipt?'sent':'failed';
      q.run('UPDATE approval_log SET reminder=? WHERE key=?',row.reminder,key);
      if (receipt) return;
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
    if (lane.grant) for (const r of pending.values()) refresh(r,now);
    if (lane.retired.has(key)) {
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
      if (row) settle(row,data.outcome);
      else lane.retired.set(key,data.outcome);
      return {key,closed:true};
    } else requireThat(kind==='poll' && exact(data,['kind','key']));
    if (!row) return {key,closed:true};
    refresh(row,now);
    if (!pending.has(key)) return {key,closed:true};
    automatic(row);
    if (row.choice==='allowed-once' && !row.delivered) {
      // A grant may preselect a parallel operation solely to suppress a
      // reminder. Don't attribute a local response to an unpolled grant.
      if (row.decision==='auto'||row.decision==='full') recordDecision(row,row.decision);
      row.delivered=true;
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
      for (const r of lane.pending.values()) {
        refresh(r,now);
        if (!lane.pending.has(r.key)) continue;
        approvals.push({job:lane.id,step:lane.step,target:lane.target,key:r.key,tool:r.tool,args:r.args,...(r.reason?{reason:r.reason}:{}),
          deadline:r.deadline,choice:r.choice||null,expired:!!r.expired,connected:now-r.last<15000,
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
        const end=r.ended??now;
        waitMs+=Math.max(0,end-Math.max(r.opened,until));
        until=Math.max(until,end);
        if (!last || end>=(last.ended??now)) last=r;
      }
      const activeMs=Math.max(0,(last.finished??now)-last.started-waitMs);
      j.approvalTiming={waitMs,activeMs,...receipt(last)};
    }
    return approvals;
  }
  function history() {
    const taskGrants=[],stepPolicies=[];
    for (const lane of lanes.values()) if (live(lane)) {
      if (lane.target==='mac') stepPolicies.push(stepPolicy(lane));
      if (!lane.grant) continue;
      const {key,active,confirmed}=lane.grant;
      taskGrants.push({job:lane.id,step:lane.step,target:lane.target,goal:lane.goal,scope:lane.grant.scope,editRoot:lane.grant.editRoot,key,active,confirmed});
    }
    // Checking liveness above may have closed a callback. Include that
    // receipt in this snapshot instead of waiting for a second refresh.
    const approvalHistory=q.db.prepare(`SELECT ${receiptColumns},coalesce(a.reminder,'unknown') AS reminder
      FROM approval_log a JOIN jobs j ON j.id=a.job
      WHERE a.ended IS NOT NULL ORDER BY a.ended DESC,a.rowid DESC LIMIT ?`).all(q.options().approvalHistory??24).map(r=>({
        job:r.job,step:r.step,target:r.target,opened:r.opened,ended:r.ended,deadline:r.deadline,reminder:r.reminder,...receipt(r)
      }));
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
  return {start,device,decide,state,history,sweep,changeMode,close:()=>{closed=true;for(const l of lanes.values())stop(l)}};
}
