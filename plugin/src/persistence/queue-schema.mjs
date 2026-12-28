import {requestSchema} from './request-repository.mjs';
import {dependencySchema} from './dependency-repository.mjs';
import {requireThat} from '../utils.mjs';

// Run inside the queue's startup transaction so a failed migration preserves the old schema.
export function migrateQueue(q) {
  q.db.exec(requestSchema);
  q.db.exec(`
    CREATE TABLE IF NOT EXISTS relay_jobs (id TEXT PRIMARY KEY) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS quick_jobs (id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS retired_probes (id TEXT PRIMARY KEY) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS file_windows (id TEXT PRIMARY KEY, days INTEGER NOT NULL);
    -- Only definitive failures. Older hosts and interrupted sends give us
    -- no evidence that the provider did not receive a message.
    CREATE TABLE IF NOT EXISTS delivery_failures (id TEXT PRIMARY KEY, reason TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY, origin TEXT NOT NULL, goal TEXT NOT NULL,
      target TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', step INTEGER NOT NULL DEFAULT 0,
      left_count INTEGER NOT NULL DEFAULT 4, state TEXT NOT NULL DEFAULT 'queued',
      created INTEGER NOT NULL, expires INTEGER NOT NULL, updated INTEGER NOT NULL,
      progress TEXT NOT NULL DEFAULT '', result TEXT, receipt TEXT, diagnostic INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS inbox ON jobs(state,target,created);
    CREATE TABLE IF NOT EXISTS seen (id TEXT, mark TEXT, PRIMARY KEY(id,mark));
    CREATE TABLE IF NOT EXISTS nonces (nonce TEXT PRIMARY KEY, until_ms INTEGER);
    CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY,v TEXT);
    CREATE TABLE IF NOT EXISTS roots (id TEXT PRIMARY KEY, origin TEXT);
    -- roots alone cannot distinguish a refused request from a pruned job.
    CREATE TABLE IF NOT EXISTS submissions (id TEXT PRIMARY KEY, minutes INTEGER NOT NULL, accepted INTEGER NOT NULL) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS job_limits (id TEXT PRIMARY KEY, handoffs INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS job_access (job TEXT PRIMARY KEY,device TEXT NOT NULL,
      revision INTEGER NOT NULL,eligible INTEGER NOT NULL);
    ${dependencySchema}
    CREATE TABLE IF NOT EXISTS worker_contact (id TEXT PRIMARY KEY, step INTEGER NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS step_reports (
      id TEXT NOT NULL, step INTEGER NOT NULL, digest TEXT NOT NULL, late_at INTEGER, outcome TEXT,
      PRIMARY KEY(id,step)
    ) WITHOUT ROWID;
    -- A rolled-back host must not mistake an intervention for a paused handoff.
    CREATE TRIGGER IF NOT EXISTS protect_outcomes BEFORE UPDATE OF state ON jobs
      WHEN OLD.state='paused' AND NEW.state IN ('queued','ready')
        AND EXISTS (SELECT 1 FROM step_reports WHERE id=OLD.id AND step=OLD.step AND outcome IS NOT NULL)
      BEGIN SELECT RAISE(ABORT, 'close and resubmit'); END;
    CREATE TRIGGER IF NOT EXISTS protect_budget BEFORE UPDATE OF left_count ON jobs
      WHEN NEW.left_count > OLD.left_count AND EXISTS (SELECT 1 FROM job_limits WHERE id=OLD.id)
      BEGIN SELECT RAISE(ABORT, 'handoff limit reached'); END;
  `);
  // Keep the index name, job columns and states understood by a rolled-back host.
  // Both versions recheck eligibility under BEGIN IMMEDIATE before every claim.
  const columns = q.db.prepare('PRAGMA index_info(occupied)').all().map(c => c.name).join(',');
  if (columns === 'target') q.db.exec('DROP INDEX occupied');
  else requireThat(!columns || columns === 'target,diagnostic', 'unexpected queue index');
  // Validate a legacy database before migrating it. Keep the old index name
  // for rollback. Work admission is serialized by the claim transaction.
  if (!columns || columns==='target')
    q.db.exec("CREATE UNIQUE INDEX occupied ON jobs(target,diagnostic) WHERE state='running'");
  if (!q.one("SELECT sql FROM sqlite_master WHERE type='index' AND name='occupied'").sql.includes('diagnostic=1'))
    q.db.exec("DROP INDEX occupied; CREATE UNIQUE INDEX occupied ON jobs(target,diagnostic) WHERE state='running' AND diagnostic=1");
}
