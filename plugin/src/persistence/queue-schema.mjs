import {requestSchema} from './request-repository.mjs';
import {chatSchema,assertChatSchema} from './chat-repository.mjs';
import {dependencySchema} from './dependency-repository.mjs';
import {requireThat} from '../utils.mjs';

// The scheduler creates current tables only. All existing queues must have
// been converted offline, with their historical receipts left untouched.
export const approvalColumns={
  key:'TEXT PRIMARY KEY',job:'TEXT NOT NULL',step:'INTEGER NOT NULL',started:'INTEGER NOT NULL',
  opened:'INTEGER NOT NULL',ended:'INTEGER',outcome:'TEXT',finished:'INTEGER',target:'TEXT',
  deadline:'INTEGER',reminder:'TEXT',decision:'TEXT',conflict_at:'INTEGER',second_outcome:'TEXT',
  ended_by:'TEXT',grant_activated:'INTEGER',receipt_deadline:'INTEGER',late_at:'INTEGER',
  late_outcome:'TEXT',audit:'TEXT',decided_at:'INTEGER'
};
export const approvalSchema=`
  CREATE TABLE IF NOT EXISTS approval_log (${Object.entries(approvalColumns).map(([k,v])=>k+' '+v).join(',')});
  CREATE INDEX IF NOT EXISTS approvals_step ON approval_log(job,step,opened);
  CREATE INDEX IF NOT EXISTS approvals_recent ON approval_log(ended);`;
export const limitTarget="origin_target TEXT CHECK(origin_target IN ('mac','server'))";
export const limitsSchema='CREATE TABLE IF NOT EXISTS job_limits(id TEXT PRIMARY KEY,handoffs INTEGER NOT NULL,'+limitTarget+');';
export const occupiedSchema="CREATE UNIQUE INDEX occupied ON jobs(target,diagnostic) WHERE state='running' AND diagnostic=1";

export function assertQueueSchema(db){
  const message='offline queue conversion required: maintenance/migrate-queue.mjs';
  const columns=table=>db.prepare('PRAGMA table_info('+table+')').all().map(c=>c.name);
  const approvals=new Set(columns('approval_log'));
  requireThat(columns('job_limits').includes('origin_target') &&
    Object.keys(approvalColumns).every(name=>approvals.has(name)) &&
    db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='occupied'").get()?.sql===occupiedSchema,message);
  requireThat(!db.prepare(`SELECT 1 FROM jobs j LEFT JOIN job_limits l ON l.id=j.id
    WHERE l.id IS NULL OR j.left_count<0 OR j.left_count>l.handoffs LIMIT 1`).get(),message);
}

export function initializeQueue(q) {
  const existing=q.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='jobs'");
  // An existing queue may still have its chat history in a separate log.
  // Creating the table here could reuse message IDs before offline import.
  if(existing)assertQueueSchema(q.db);
  else q.db.exec(chatSchema);
  assertChatSchema(q);
  createQueueTables(q.db);
  if(!existing)q.db.exec(occupiedSchema);
}

export function createQueueTables(db){
  db.exec(approvalSchema);
  db.exec(limitsSchema);
  db.exec(`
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
    CREATE TABLE IF NOT EXISTS job_access (job TEXT PRIMARY KEY,device TEXT NOT NULL,
      revision INTEGER NOT NULL,eligible INTEGER NOT NULL);
    ${dependencySchema}
    CREATE TABLE IF NOT EXISTS worker_contact (id TEXT PRIMARY KEY, step INTEGER NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS step_reports (
      id TEXT NOT NULL, step INTEGER NOT NULL, digest TEXT NOT NULL, late_at INTEGER, outcome TEXT,
      PRIMARY KEY(id,step)
    ) WITHOUT ROWID;
    -- An intervention must never be resumed as a paused handoff.
    CREATE TRIGGER IF NOT EXISTS protect_outcomes BEFORE UPDATE OF state ON jobs
      WHEN OLD.state='paused' AND NEW.state IN ('queued','ready')
        AND EXISTS (SELECT 1 FROM step_reports WHERE id=OLD.id AND step=OLD.step AND outcome IS NOT NULL)
      BEGIN SELECT RAISE(ABORT, 'close and resubmit'); END;
    CREATE TRIGGER IF NOT EXISTS protect_budget BEFORE UPDATE OF left_count ON jobs
      WHEN NEW.left_count > OLD.left_count AND EXISTS (SELECT 1 FROM job_limits WHERE id=OLD.id)
      BEGIN SELECT RAISE(ABORT, 'handoff limit reached'); END;
  `);
  db.exec(requestSchema);
}
