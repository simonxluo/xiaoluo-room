import {requireThat} from './utils.mjs';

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
    hasRoot: id=>!!q.one('SELECT 1 FROM roots WHERE id=?',id),
    submission: id=>q.one('SELECT minutes,accepted FROM submissions WHERE id=?',id),
    matching: prefix=>q.db.prepare('SELECT * FROM jobs WHERE diagnostic=0 AND id LIKE ? LIMIT 2').all(prefix+'%'),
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
