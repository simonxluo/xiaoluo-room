import {defaults} from '../room-config.mjs';
import {requireThat} from '../utils.mjs';
import {auditSnapshot} from '../domain/approval-audit.mjs';

const receiptColumns=`a.job,a.step,a.target,a.opened,a.ended,a.outcome,a.deadline,a.decision,a.audit,a.decided_at,a.rowid AS slot,
  a.grant_activated,a.receipt_deadline,a.late_at,a.late_outcome,
  a.ended_by,a.conflict_at,a.second_outcome,j.updated AS job_updated,j.state AS job_state,
  j.step AS job_step,j.target AS job_target`;

// The queue owns the SQLite connection and transaction boundaries.
export function approvalRepository(q,audit=false) {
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
      ['grant_activated','INTEGER'],['receipt_deadline','INTEGER'],['late_at','INTEGER'],['late_outcome','TEXT'],
      ['audit','TEXT'],['decided_at','INTEGER']])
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
  function open(lane,data,now,deadline) {
    q.run('INSERT INTO approval_log(key,job,step,started,opened,target,deadline,audit) VALUES(?,?,?,?,?,?,?,?)',
      data.key,lane.id,lane.step,lane.started,now,lane.target,deadline,
      audit?JSON.stringify(auditSnapshot(lane.goal,data)):null);
  }
  function decide(key,decision) {
    requireThat(q.run('UPDATE approval_log SET decision=?,decided_at=?,grant_activated=? WHERE key=? AND ended IS NULL AND decision IS NULL',
      decision,q.now(),['step','task'].includes(decision)?0:null,key)===1);
  }
  function settle(row,outcome,at,source,activate) {
    return q.run(`UPDATE approval_log SET ended=?,outcome=?,ended_by=?,
      grant_activated=coalesce(?,grant_activated) WHERE key=? AND ended IS NULL`,
      at,outcome,source,activate?1:null,row.key);
  }
  function finish(lane) {
    q.run('UPDATE approval_log SET finished=? WHERE job=? AND step=? AND finished IS NULL',q.now(),lane.id,lane.step);
  }
  function sweep() {
    q.run('DELETE FROM approval_log WHERE job NOT IN (SELECT id FROM jobs)');
  }
  function remind(key,status) {
    q.run('UPDATE approval_log SET reminder=? WHERE key=?',status,key);
  }
  function late(now,data,key,id,step) {
    q.run(`UPDATE approval_log SET late_at=?,late_outcome=?
      WHERE key=? AND job=? AND step=? AND late_at IS NULL`,now,data.outcome,key,id,step);
  }
  function conflict(now,data,key,id,step) {
    q.run(`UPDATE approval_log SET conflict_at=?,second_outcome=?
      WHERE key=? AND job=? AND step=? AND conflict_at IS NULL`,now,data.outcome,key,id,step);
  }
  function delivered(until,key,decision) {
    q.tx(()=>{
      if(decision)decide(key,decision);
      requireThat(q.run('UPDATE approval_log SET receipt_deadline=? WHERE key=? AND ended IS NULL',until,key)===1);
    });
  }
  function timings(jobs) {
    return jobs.length?q.db.prepare(`SELECT ${receiptColumns},a.started,a.finished
      FROM approval_log a JOIN jobs j ON j.id=a.job AND j.step=a.step
      WHERE a.job IN (${jobs.map(()=>'?').join(',')}) ORDER BY a.opened,a.rowid`).all(...jobs.map(j=>j.id)):[];
  }
  function historyFor(job,step,target,ended,slot) {
    return q.db.prepare(`SELECT ${receiptColumns},coalesce(a.reminder,'unknown') AS reminder
      FROM approval_log a JOIN jobs j ON j.id=a.job
      WHERE a.job=? AND a.step=? AND a.target=? AND a.ended IS NOT NULL
        AND (a.ended,a.rowid)<(?,?) ORDER BY a.ended DESC,a.rowid DESC LIMIT 41`)
      .all(job,step,target,ended,slot);
  }
  function recent() {
    const approvalHistory=q.db.prepare(`SELECT ${receiptColumns},coalesce(a.reminder,'unknown') AS reminder
      FROM approval_log a JOIN jobs j ON j.id=a.job
      WHERE a.ended IS NOT NULL ORDER BY a.ended DESC,a.rowid DESC LIMIT ?`).all(q.options().approvalHistory??defaults.approvalHistory);
    const blockedApprovals=q.db.prepare(`SELECT j.id AS job,j.step,j.target,j.updated
      FROM jobs j JOIN step_reports s ON j.id=s.id AND j.step=s.step
      WHERE j.state='paused' AND s.outcome='needs_approval' ORDER BY j.updated DESC LIMIT 16`).all();
    return {approvalHistory,blockedApprovals};
  }
  return {open,decide,settle,finish,sweep,remind,late,conflict,delivered,timings,historyFor,recent};
}
