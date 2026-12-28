import {requireThat} from '../utils.mjs';

// Run with admission stopped. An older scheduler would interpret a relay
// as ordinary work and could dispatch or renew it without checking its stage.
export function checkRollback(db) {
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='relay_jobs'").get())return;
  const pending=db.prepare(`SELECT 1 FROM relay_jobs JOIN jobs USING(id)
    WHERE state NOT IN ('done','cancelled') LIMIT 1`).get();
  requireThat(!pending,'unfinished relay prevents downgrade');
}

// All repositories share the Queue connection. The caller owns the transaction
// when multiple repositories participate in the same synchronous operation.
export function jobRepository(q) {
  function bindPrincipal(bound) {
    q.tx(()=>{
      const previous=q.setting('principal');
      if (previous) return requireThat(previous===bound,'different owner');
      requireThat(!q.setting('mac') && !q.one('SELECT 1 FROM jobs LIMIT 1'),'old database needs owner verification');
      q.set('principal',bound);
    });
  }
  function pair(next,reset) {
    q.tx(()=>{
      requireThat(!q.one("SELECT 1 FROM jobs WHERE state NOT IN ('cancelled','done')"),
        '请先完成或关闭未结束的任务，再变更 Mac 配对。');
      if(q.setting('mac')!==next)
        q.run("INSERT OR IGNORE INTO retired_probes SELECT id FROM jobs WHERE diagnostic=1 AND target='mac'");
      q.set('mac',next);
      return reset();
    });
  }
  function busyForUpdate() {
    return !!q.one(`SELECT 1 FROM jobs WHERE target='mac' AND
      (state IN ('queued','running') OR (state='unknown' AND result IS NULL))
      UNION ALL SELECT 1 FROM approval_log WHERE target='mac' AND ended IS NULL LIMIT 1`);
  }
  function reschedule({id,step},expires,now,final) {
    if(q.fenced && !q.db.isTransaction)return q.tx(()=>reschedule({id,step},expires,now,final));
    // A handoff may have raced a lost approval/end. Never transfer unused
    // approval credit to the next step or extend an already expired job.
    q.run("UPDATE jobs SET expires=? WHERE id=? AND step=? AND state='running' AND expires>?",expires,id,step,now);
    if(final)q.run("UPDATE jobs SET expires=min(expires,?) WHERE id=? AND step=? AND state='queued'",expires,id,step+1);
  }
  return {
    bindPrincipal,pair,busyForUpdate,reschedule,
    relay:id=>!!q.one('SELECT 1 FROM relay_jobs WHERE id=?',id),
    stepOutcome:(id,step)=>q.one('SELECT outcome FROM step_reports WHERE id=? AND step=?',id,step)?.outcome??null,
    hasRoot: id=>!!q.one('SELECT 1 FROM roots WHERE id=?',id),
    submission: id=>q.one('SELECT minutes,accepted FROM submissions WHERE id=?',id),
    matching: (prefix,binding)=>q.db.prepare(`SELECT j.* FROM jobs j
      ${binding?"JOIN room_inbound r ON r.id=j.id AND r.binding=? AND r.route='work'":''}
      WHERE j.diagnostic=0 AND j.id BETWEEN ? AND ? LIMIT 2`)
      .all(...(binding?[binding]:[]),prefix.padEnd(32,'0'),prefix.padEnd(32,'f')),
    // No approval callback, tool arguments, receipt token or handoff note can
    // leave the repository through this read-only conversation projection.
    fact: (binding,id)=>q.one(`SELECT j.id,j.goal,j.target,j.step,j.state,j.progress,j.result,
      CASE WHEN j.id IN relay_jobs THEN 2-j.left_count END AS relayStage,
      j.created,j.updated,j.expires,j.id IN quick_jobs AS quick,coalesce(j.receipt<>'',0) AS receipt,
      s.late_at AS lateEvidenceAt,s.outcome,d.reason AS deliveryIssue,
      EXISTS (SELECT 1 FROM job_dependencies x WHERE x.job=j.id
        AND NOT EXISTS (SELECT 1 FROM job_acceptance WHERE job=x.parent)) AS waiting
      FROM jobs j JOIN room_inbound r ON r.id=j.id AND r.route='work' AND r.binding=?
      LEFT JOIN step_reports s ON s.id=j.id AND s.step=j.step
      LEFT JOIN delivery_failures d ON d.id=j.id
      WHERE j.id=? AND j.diagnostic=0`,binding,id),
    // Prefer an open request over a settled sibling. Reading approvalHub.state()
    // would refresh the live lane and can change the database.
    openApprovals: binding=>q.db.prepare(`SELECT a.job,a.target,a.step,
      coalesce(a.receipt_deadline,a.deadline) AS deadline,a.decision IS NOT NULL AS choice
      FROM approval_log a JOIN jobs j ON j.id=a.job AND j.target=a.target AND j.step=a.step
      JOIN room_inbound r ON r.id=j.id AND r.binding=? AND r.route='work'
      WHERE a.ended IS NULL AND j.state='running'`).all(binding),
    approval: ({id,step,target})=>q.one(`SELECT ended,decision IS NOT NULL AS decided,
      coalesce(receipt_deadline,deadline) AS due,
      CASE WHEN conflict_at IS NOT NULL THEN 'unconfirmed' ELSE coalesce(late_outcome,outcome) END AS outcome
      FROM approval_log WHERE job=? AND step=? AND target=?
      ORDER BY ended IS NULL DESC, (ended IS NULL AND decision IS NULL) DESC, ended DESC, opened DESC
      LIMIT 1`,id,step,target),
    macRunning: ()=>!!q.one("SELECT 1 FROM jobs WHERE target='mac' AND state='running'"),
    cancelled: (id,step,target)=>!!q.one(
      "SELECT 1 FROM jobs WHERE id=? AND step=? AND target=? AND state='cancelled'",id,step,target),
    live: ({id,step,target})=>!!q.one(
      "SELECT 1 FROM jobs WHERE id=? AND step=? AND target=? AND diagnostic=0 AND state='running' AND expires>?",
      id,step,target,q.now()),
    deliveryIssue: id=>q.one('SELECT reason FROM delivery_failures WHERE id=?',id)?.reason,
    keepWindow: (id,days)=>q.run('INSERT OR IGNORE INTO file_windows VALUES (?,?)',id,days),
    hasClaims: ()=>!!q.one('SELECT 1 FROM room_claims LIMIT 1'),
    archived: (id,step,device)=>q.db.prepare(`SELECT role,sha,size,ext FROM room_assets JOIN room_claims USING(id,step)
      WHERE id=? AND step=? AND device=? AND published IS NOT NULL AND archived=size`).all(id,step,device),
    storageState(id) {
      const {complete}=q.one('SELECT min(archived=size) complete FROM room_assets WHERE id=? AND published IS NOT NULL',id);
      return complete==null ? null : complete?'archived':'received';
    }
  };
}
