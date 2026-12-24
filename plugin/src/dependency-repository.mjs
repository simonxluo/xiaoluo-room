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

export function dependencyRepository(q) {
  return {
    parent: id=>q.one('SELECT parent FROM job_dependencies WHERE job=?',id)?.parent,
    accepted: id=>!!q.one('SELECT 1 FROM job_acceptance WHERE job=?',id),
    acceptedReceipt: (id,step,digest)=>!!q.one(
      'SELECT 1 FROM job_acceptance WHERE job=? AND step=? AND digest=?',id,step,digest),
    hasOutcome: (id,step)=>!!q.one(
      'SELECT 1 FROM step_reports WHERE id=? AND step=? AND outcome IS NOT NULL',id,step),
    receipt: (id,step,digest)=>q.one(`SELECT step FROM step_reports WHERE id=? AND step<=? AND digest=?
      AND late_at IS NULL AND outcome IS NULL ORDER BY step DESC LIMIT 1`,id,step,digest),
    hasWaitingChild: id=>!!q.one(`SELECT 1 FROM job_dependencies d JOIN jobs c ON c.id=d.job
      WHERE d.parent=? AND c.state IN ('queued','expired') AND c.result IS NULL`,id),
    accept: (id,step,digest)=>q.run(
      'INSERT INTO job_acceptance(job,step,digest,at) VALUES (?,?,?,?)',id,step,digest,q.now())
  };
}
