import { randomUUID } from 'node:crypto';
import { hash, requireThat } from './queue.mjs';
import { safeText } from './privacy.mjs';

const token = s=>typeof s==='string' && /^[a-f0-9]{32}$/.test(s);
const exact = (obj,keys)=>obj && typeof obj==='object' && !Array.isArray(obj) &&
  Object.keys(obj).length===keys.length && keys.every(k=>Object.hasOwn(obj,k));
const outcomes = ['allowed-once','rejected','cancelled','unavailable','unconfirmed'];
const hidden = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/u;
export const approvalWindow = 300000;
export const approvalVersion = 1;

// Display the entire operation or withhold it. Never authorize a shortened preview.
export function displayable(tool,args) {
  if (typeof tool!=='string' || !/^[\w./:-]{1,96}$/.test(tool) || !safeText(tool) ||
      typeof args!=='string' || !args || Buffer.byteLength(args)>3000 ||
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

// One volatile channel per running step. Only timing and outcomes survive restart.
// No tool data, RPC identifiers or executable permission is written to the database.
export function approvalHub(q,{notify,ready}) {
  const lanes=new Map();
  q.db.exec(`CREATE TABLE IF NOT EXISTS approval_log (
    key TEXT PRIMARY KEY, job TEXT NOT NULL, step INTEGER NOT NULL, started INTEGER NOT NULL,
    opened INTEGER NOT NULL, ended INTEGER, outcome TEXT, finished INTEGER);
    CREATE INDEX IF NOT EXISTS approvals_step ON approval_log(job,step,opened);`);
  const now=q.now();
  q.run("UPDATE approval_log SET ended=?,outcome='unconfirmed' WHERE ended IS NULL",now);
  q.run('UPDATE approval_log SET finished=? WHERE finished IS NULL',now);
  function settle(row,outcome,at=q.now()) {
    if (!row.pending.delete(row.key)) return;
    row.retired.add(row.key);
    q.run('UPDATE approval_log SET ended=?,outcome=? WHERE key=? AND ended IS NULL',at,outcome,row.key);
  }
  function stop(lane) {
    if (!lane || !lanes.delete(lane.target)) return;
    for (const r of lane.pending.values()) settle(r,'unconfirmed');
    q.run('UPDATE approval_log SET finished=? WHERE job=? AND step=? AND finished IS NULL',q.now(),lane.id,lane.step);
  }
  function live(lane) {
    if (!lane || lanes.get(lane.target)!==lane) return false;
    const j=q.one("SELECT 1 FROM jobs WHERE id=? AND step=? AND target=? AND diagnostic=0 AND state='running' AND expires>?",
      lane.id,lane.step,lane.target,q.now());
    if (!j) stop(lane);
    return !!j;
  }
  function refresh(row,now) {
    if (now>=row.deadline) {
      row.choice='rejected';
      row.expired=true;
      if (now>=row.deadline+15000) settle(row,'unconfirmed',now);
    }
  }
  function sweep() {
    for (const lane of lanes.values()) if (live(lane)) {
      for (const row of lane.pending.values()) refresh(row,q.now());
    }
    q.run('DELETE FROM approval_log WHERE job NOT IN (SELECT id FROM jobs)');
  }
  function exchange(lane,data) {
    requireThat(ready() && live(lane) && token(data?.key));
    const {key,kind}=data, now=q.now(), {pending,id,step,target}=lane;
    if (lane.retired.has(key)) return {key,closed:true};
    let row=pending.get(key);
    if (kind==='open') {
      requireThat(exact(data,['kind','key','deadline','tool','args']) &&
        Number.isSafeInteger(data.deadline) && data.deadline<=lane.expires &&
        data.deadline<=now+approvalWindow+60000 && data.deadline>now &&
        (data.tool===null && data.args===null || displayable(data.tool,data.args)));
      if (!row) {
        requireThat(pending.size<8 && lane.count<24);
        q.run('INSERT INTO approval_log(key,job,step,started,opened) VALUES(?,?,?,?,?)',key,id,step,lane.started,now);
        row={...data,requested:data.deadline,deadline:Math.min(data.deadline,now+approvalWindow),
          pending,retired:lane.retired,opened:now};
        pending.set(key,row);
        lane.count++;
        // A single generic reminder. Neither the arguments nor a decision link enter IM.
        if (notify) void Promise.resolve().then(()=>{
          if (pending.has(key) && ready() && live(lane) && q.now()<row.deadline)
            return notify({id:hash('approval:'+key).slice(0,32),target,job:id});
        }).catch(()=>console.warn('[room] approval reminder unconfirmed'));
      }
      requireThat(row.tool===data.tool && row.args===data.args && row.requested===data.deadline);
    } else if (kind==='end') {
      requireThat(exact(data,['kind','key','outcome']) && outcomes.includes(data.outcome));
      if (row) settle(row,data.outcome);
      else if (lane.retired.size<48) lane.retired.add(key);
      return {key,closed:true};
    } else requireThat(kind==='poll' && exact(data,['kind','key']));
    if (!row) return {key,closed:true};
    refresh(row,now);
    row.last=now;
    return {key,deadline:row.deadline,choice:row.choice||null};
  }
  function start(job) {
    const {target,id,step,expires}=job;
    stop(lanes.get(target));
    const lane={id,step,target,expires,started:q.now(),pending:new Map(),retired:new Set(),count:0,lease:randomUUID().replaceAll('-','')};
    lanes.set(target,lane);
    return {lease:lane.lease,exchange:data=>live(lane)&&ready()?exchange(lane,data):{key:data.key,closed:true},
      close:()=>{if(lanes.get(target)===lane)stop(lane)}};
  }
  function device(data) {
    const lane=lanes.get('mac');
    requireThat(exact(data,['id','step','op','protocol','lease','request']) && lane && lane.id===data.id &&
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
    const row=lane.pending.get(key), now=q.now();
    requireThat(row && !row.choice && now<row.deadline && now-row.last<15000 &&
      (choice==='rejected' || (choice==='allowed-once' && row.tool!==null)));
    row.choice=choice;
    return '决定已提交，等待原设备确认。';
  }
  function state(jobs) {
    const approvals=[], now=q.now();
    for (const lane of lanes.values()) if (live(lane)) {
      for (const r of lane.pending.values()) {
        refresh(r,now);
        if (!lane.pending.has(r.key)) continue;
        approvals.push({job:lane.id,step:lane.step,target:lane.target,key:r.key,tool:r.tool,args:r.args,
          deadline:r.deadline,choice:r.choice||null,expired:!!r.expired,connected:now-r.last<15000});
      }
    }
    // Only the bounded history window. Overlapping approvals suspend a single clock.
    const history=jobs.length?q.db.prepare(`SELECT a.* FROM approval_log a JOIN jobs j ON j.id=a.job AND j.step=a.step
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
      j.approvalTiming={waitMs,activeMs,outcome:last.outcome};
    }
    return approvals;
  }
  return {start,device,decide,state,sweep,close:()=>{for(const l of lanes.values())stop(l)}};
}
