import {requestRepository,requestSchema} from './request-repository.mjs';
import {configureFence} from './write-fence.mjs';
import {defaults,schema} from './room-config.mjs';
import { safeText, ownerText } from './privacy.mjs';
import { readResult, reviewRequired, resultState, isTerminal, validRelaySummary } from './results.mjs';
import {accessPolicy} from './access.mjs';
import {jobRepository} from './job-repository.mjs';
import {dependencySchema,dependencyReady,dependencyRepository} from './dependency-repository.mjs';
import {checkDependency,dependencyView,blockedByParent} from './dependencies.mjs';
import { chmodSync, openSync, closeSync, constants, statSync } from 'node:fs';
import { dirname } from 'node:path';
import {openDatabase} from './database.mjs';
import { hash, requireThat } from './utils.mjs';
// Existing clients may still import these helpers from the queue.
export {hash, requireThat};
const validText = (s, max = 2800) => typeof s === 'string' && s.trim() && s.length <= max && safeText(s);
const device = s => ['server', 'mac'].includes(s);
const fingerprint = (target, text) => hash(target + ':' + text.normalize('NFKC').toLowerCase().replace(/\s+/g, ''));
const day = 86400000;
const active = "('queued','running','ready','sending')";
const pending = "('queued','running','ready','sending','paused','expired','unknown')";
const reviewReason='结果待核对，请检查设备记录，不会自动重跑';
const unpairedReason='Mac 未配对，无法交接。请核对已完成的操作，关闭任务后配对并重新提交';
const unpairedHandoff={error:unpairedReason,unpaired:true};
const submissionHints=new Map([
  ['queue full','任务队列已满，本次未排队。请等有空位后重新提交。'],
  ['rate limited','已达到每分钟的任务上限，本次未排队。请稍后重新提交。'],
  ['diagnostic pending','已有连接检查在进行，本次未排队。请查看原检查的进度。'],
  ['quick unavailable','快问需要 Mac 接收器 2.6 以上在线且执行器就绪，本次未排队。'],
  ['请先在控制台配对 Mac。','Mac 尚未配对，本次未排队。请先在控制台的双机协作中配对 Mac。']
]);
export class DispatchHeld extends Error {
  constructor(target, id) {
    super(`${target==='mac'?'Mac':'服务器'} 任务 ${id.slice(0,8)} 的执行结果待核对。本次请求未排队，请核对后再提交。`);
    this.blocker=id;
    this.code = 'EXECUTION_UNRESOLVED';
  }
}
const outcomes = {
  needs_input:'还需补充信息，请关闭后带上完整要求重新提交',
  needs_approval:'步骤已暂停，请核对审批回执、沙箱和文件权限。已结束的申请不能补批',
  failed:'执行失败，请核对原因后关闭任务'
};

export class Queue {
  jobs=jobRepository(this);
  requests=requestRepository(this);
  dependencies=dependencyRepository(this);
  constructor(path, clock = Date.now) {
    this.now = clock;
    this.limit = () => 1;
    this.macPaired = () => true;
    this.options=()=>defaults;
    if (path !== ':memory:') {
      const dir = statSync(dirname(path));
      requireThat(dir.isDirectory() && !(dir.mode & 0o077) && dir.uid === process.getuid(), 'private database directory required');
      const fd = openSync(path, constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
      closeSync(fd);
      const st = statSync(path);
      requireThat(st.isFile() && st.nlink === 1 && st.uid === process.getuid(), 'private database required');
      chmodSync(path,0o600);
    }
    this.db = openDatabase(path,'queue');
    try {
      this.fenced=!!this.one("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='room_guard_jobs_INSERT'");
      this.tx(() => this.#migrate());
    }
    catch (err) { this.db.close(); throw err; }
  }
  protectWrites(){
    // Older databases already have the original fences. Install newly
    // protected tables too, in the same startup transaction.
    this.tx(()=>configureFence(this.db,true));
    this.fenced=true;
  }
  #migrate() {
    this.db.exec(requestSchema);
    this.db.exec(`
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
    const columns = this.db.prepare('PRAGMA index_info(occupied)').all().map(c => c.name).join(',');
    if (columns === 'target') this.db.exec('DROP INDEX occupied');
    else requireThat(!columns || columns === 'target,diagnostic', 'unexpected queue index');
    // Validate a legacy database before migrating it. Keep the old index name
    // for rollback. Work admission is serialized by the claim transaction.
    if (!columns || columns==='target')
      this.db.exec("CREATE UNIQUE INDEX occupied ON jobs(target,diagnostic) WHERE state='running'");
    if (!this.one("SELECT sql FROM sqlite_master WHERE type='index' AND name='occupied'").sql.includes('diagnostic=1'))
      this.db.exec("DROP INDEX occupied; CREATE UNIQUE INDEX occupied ON jobs(target,diagnostic) WHERE state='running' AND diagnostic=1");
  }
  close() { this.guard?.close(); this.db.close(); }
  run(sql, ...values) { return this.db.prepare(sql).run(...values).changes; }
  one(sql, ...values) { return this.db.prepare(sql).get(...values); }
  tx(fn) {
    // Never hold a write lock across I/O or commit a pending promise.
    requireThat(fn.constructor.name!=='AsyncFunction','synchronous transaction required');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if(this.fenced)this.db.exec('INSERT INTO room_write_scope VALUES(1)');
      const value = fn();
      if(this.fenced)this.db.exec('DELETE FROM room_write_scope');
      requireThat(typeof value?.then!=='function','synchronous transaction required');
      this.db.exec('COMMIT');
      return value;
    } catch (err) { if(this.db.isTransaction)this.db.exec('ROLLBACK'); throw err; }
  }
  get(id) { return this.one('SELECT * FROM jobs WHERE id=?', id); }
  setting(k) { return this.one('SELECT v FROM settings WHERE k=?', k)?.v; }
  policyFor(id,policy){
    if(policy.mode!=='full')return policy;
    const birth=this.one('SELECT * FROM job_access WHERE job=?',id);
    // Pre-migration jobs retain the original strict wall-clock boundary.
    const eligible=birth ? !!birth.eligible && birth.device===policy.device && birth.revision===policy.revision
      : this.get(id)?.created>policy.since;
    if(eligible)return {...policy,eligible:true};
    const scoped=birth && !birth.eligible && birth.device===policy.device &&
      birth.revision===policy.revision && !!this.requests.route(id);
    return {...policy,mode:'auto',reason:scoped?'scoped':'before-mode'};
  }
  set(k, v) { this.run('INSERT OR REPLACE INTO settings VALUES (?,?)', k, v); }
  heartbeat(id, step) {
    requireThat(typeof id === 'string' && Number.isSafeInteger(step));
    const now = this.now();
    // This proves contact only. Never advance progress, change ownership or renew a deadline.
    return this.run(`INSERT OR REPLACE INTO worker_contact(id,step,at)
      SELECT id,step,? FROM jobs WHERE id=? AND step=? AND target='mac'
      AND state='running' AND expires>?`, now, id, step, now) === 1;
  }
  sweep() {
    if(this.fenced && !this.db.isTransaction)return this.tx(()=>this.sweep());
    const now = this.now();
    this.run(`UPDATE jobs SET state=CASE WHEN state='running' THEN 'unknown' ELSE 'expired' END,
      updated=? WHERE state IN ('running','queued','ready') AND expires<=?`, now, now);
    // A diagnostic cannot invoke the model or deliver a message. A lost probe
    // must not occupy the execution lane or consume a pending slot forever.
    this.run(`UPDATE jobs SET state='cancelled',progress='连接检查未完成',updated=?
      WHERE diagnostic=1 AND state IN ('expired','unknown')`, now);
    this.run('DELETE FROM nonces WHERE until_ms<?', now);
    // Keep reviewable evidence for a waiting or renewable child even when
    // the parent's usual display/cleanup window has elapsed.
    this.run(`DELETE FROM jobs WHERE state IN ('done','cancelled') AND updated<?
      AND NOT EXISTS (SELECT 1 FROM job_dependencies d JOIN jobs c ON d.job=c.id
        WHERE d.parent=jobs.id AND c.state NOT IN ('done','cancelled'))`, now - 7 * day);
    this.requests.purge(now - 7 * day);
    this.run('DELETE FROM seen WHERE id NOT IN (SELECT id FROM jobs)');
    this.run('DELETE FROM worker_contact WHERE id NOT IN (SELECT id FROM jobs)');
    this.run('DELETE FROM step_reports WHERE id NOT IN (SELECT id FROM jobs)');
    this.run('DELETE FROM relay_jobs WHERE id NOT IN (SELECT id FROM jobs)');
    this.run('DELETE FROM quick_jobs WHERE id NOT IN (SELECT id FROM jobs)');
    this.run('DELETE FROM retired_probes WHERE id NOT IN (SELECT id FROM jobs)');
    this.run('DELETE FROM file_windows WHERE id NOT IN (SELECT id FROM jobs)');
    this.run('DELETE FROM delivery_failures WHERE id NOT IN (SELECT id FROM jobs)');
    this.run('DELETE FROM job_limits WHERE id NOT IN (SELECT id FROM jobs)');
    this.run('DELETE FROM job_access WHERE job NOT IN (SELECT id FROM jobs)');
    this.run('DELETE FROM job_dependencies WHERE job NOT IN (SELECT id FROM jobs)');
    this.run('DELETE FROM job_acceptance WHERE job NOT IN (SELECT id FROM jobs) AND job NOT IN (SELECT parent FROM job_dependencies)');
  }
  // Only the single server host calls this at startup. A submitted action may have succeeded.
  recover() {
    if(this.fenced && !this.db.isTransaction)return this.tx(()=>this.recover());
    this.run("UPDATE jobs SET state='unknown',updated=? WHERE state='sending' OR (target='server' AND state='running')", this.now());
    this.sweep();
  }
  #capacityIssue(target, diagnostic) {
    if (diagnostic) {
      if (this.one(`SELECT 1 FROM jobs WHERE target=? AND diagnostic=1 AND state IN ${active}`,target))
        return 'diagnostic pending';
    } else if (this.one(`SELECT count(*) n FROM jobs WHERE diagnostic=0 AND state IN ${active}`).n >= this.options().maxJobs)
      return 'queue full';
  }
  // The owner view and claims use the same fence, independently of the history window.
  quick(id) {return !!this.one('SELECT 1 FROM quick_jobs WHERE id=?',id)}
  running(target) {
    return this.one("SELECT count(*) n FROM jobs WHERE target=? AND diagnostic=0 AND state='running' AND id NOT IN quick_jobs",target).n;
  }
  blocker(target, now = this.now()) {
    requireThat(device(target));
    const job = this.one(`SELECT id,state,expires FROM jobs WHERE target=? AND diagnostic=0
      AND id NOT IN quick_jobs AND (state='running' OR (state='unknown' AND result IS NULL))
      ORDER BY state='unknown' DESC,expires<=? DESC,created,rowid LIMIT 1`,target,now);
    if (!job) return null;
    if (job.state==='unknown' || job.expires<=now) return {id:job.id,status:'review'};
    if (this.running(target)<this.limit(target)) return null;
    return {id:job.id,status:'running'};
  }
  dispatch(target, fallback) {
    const now = this.now();
    const blocker = this.blocker(target,now);
    const {queued} = this.one(`SELECT count(*) queued FROM jobs WHERE target=? AND diagnostic=0
      AND state='queued' AND id NOT IN quick_jobs AND expires>?`,target,now);
    return {status:blocker?.status ?? fallback, blockerId:blocker?.id ?? null, queued,
      ...(this.limit(target)>1 || this.running(target)>1 ? {running:this.running(target),limit:this.limit(target)} : {})};
  }
  create(task,options={}) {
    requireThat(!task.relay,'relay needs a conversation');
    const result=this.tx(()=>this.#insert(task,options));
    if (result instanceof Error) throw result;
    return result;
  }
  // The message binding and all requested steps commit together. A partial
  // comparison must never be picked up before both placements are validated.
  route(tasks,binding,options) {
    requireThat(tasks.length===1||tasks.length===2);
    const result=this.tx(()=>{
      const main=tasks[0];
      if(tasks.some(t=>t.relay))requireThat(tasks.length===1 && main.restricted && main.handoffs===1 && !main.quick && !main.after);
      const prior=this.requests.identify(main.id,binding);
      if(prior){
        requireThat(prior==='work' && this.requests.route(main.id)?.binding===binding,'request already handled');
        for(const task of tasks)requireThat(this.requests.route(task.id)?.binding===binding);
        requireThat(!!this.requests.route(main.id).peer===(tasks.length===2));
        const replay=tasks.map(task=>this.#insert(task,options));
        return {...replay[0],first:false};
      }
      this.db.exec('SAVEPOINT placements');
      let job;
      for(const [i,task] of tasks.entries()){
        requireThat(!task.diagnostic && !this.jobs.hasRoot(task.id),'request already handled');
        const row=this.#insert(task,options);
        if(row instanceof Error){
          this.db.exec('ROLLBACK TO placements; RELEASE placements');
          this.requests.remember(main.id,binding,'reply');
          if(row instanceof DispatchHeld && this.matches && !this.matches(row.blocker))
            row.submissionHint='设备有执行结果待核对，本次未排队。请从控制台核对。';
          return Object.assign(row,{refused:true});
        }
        this.requests.remember(task.id,binding,'work',tasks[1-i]?.id);
        job??=row;
      }
      this.db.exec('RELEASE placements');
      return {...job,first:true};
    });
    if(result instanceof Error)throw result;
    return result;
  }
  #insert({ id, target, goal, minutes = defaults.serverMinutes, diagnostic = false, handoffs = schema.handoffs.max, quick = false, after, restricted=false,relay=false }, {rejectUnresolved=false,quickAvailable=true}={}) {
    requireThat(typeof id === 'string' && /^[a-f0-9]{32}$/.test(id) && device(target) && validText(goal));
    requireThat(Number.isSafeInteger(minutes) && minutes>=schema.serverMinutes.min && minutes<=schema.serverMinutes.max && typeof diagnostic === 'boolean');
    requireThat(Number.isInteger(handoffs) && handoffs >= schema.handoffs.min && handoffs <= schema.handoffs.max);
    // The host sets the budget. A replay across upgrades retains the original grant.
    requireThat(typeof quick==='boolean' && (!quick || target==='mac' && !diagnostic && handoffs===0));
    requireThat(after===undefined || (!quick && !diagnostic && typeof after==='string' &&
      /^[a-f0-9]{32}$/.test(after) && after!==id));
    const origin = hash(JSON.stringify([target, goal, minutes, diagnostic,...(quick?['quick']:[]),...(relay?['relay']:[]),...(after?[{after}]:[])]));
    const old = this.one('SELECT origin FROM roots WHERE id=?', id);
    if (old) {
      requireThat(old.origin === origin, 'id conflict');
      return this.get(id) || { id, state: 'archived' };
    }
    requireThat(!diagnostic || goal==='连接检查','diagnostic accepts only a connection check');
    const now = this.now();
    this.sweep();
    if (after) checkDependency(this,id,after);
    // Only explicit host refusals commit a digest. Malformed requests and
    // infrastructure failures still roll back, as do direct Queue errors.
    const refuse=error=>{
      if (!rejectUnresolved) throw error;
      this.run('INSERT INTO roots VALUES (?,?)',id,origin);
      this.run('INSERT INTO submissions VALUES (?,?,0)',id,minutes);
      if (submissionHints.has(error.message)) error.submissionHint=submissionHints.get(error.message);
      return error;
    };
    if (target==='mac' && !this.macPaired()) return refuse(Error('请先在控制台配对 Mac。'));
    if (quick && !quickAvailable) return refuse(Error('quick unavailable'));
    if (rejectUnresolved && !diagnostic) {
      const blocker = this.blocker(target,now);
      if (blocker?.status==='review') return refuse(new DispatchHeld(target,blocker.id));
    }
    const issue=this.#capacityIssue(target,diagnostic);
    if (issue) return refuse(Error(issue));
    if (this.one('SELECT count(*) n FROM jobs WHERE created>?', now - 60000).n >= this.options().jobsPerMinute)
      return refuse(Error('rate limited'));
    this.run('INSERT INTO roots VALUES (?,?)', id, origin);
    this.run('INSERT INTO submissions VALUES (?,?,1)',id,minutes);
    if(after)this.run('INSERT INTO job_dependencies(job,parent) VALUES (?,?)',id,after);
    if(!quick && !diagnostic){
      // Snapshot in the creation transaction, even when the first step is
      // on the server. Queue order, extension and handoff cannot amend it.
      const p=accessPolicy(this).state();
      this.run('INSERT INTO job_access(job,device,revision,eligible) VALUES (?,?,?,?)',id,p.device,p.revision,+(p.mode==='full' && !restricted));
    }
    if (relay) this.run('INSERT INTO relay_jobs VALUES (?)',id);
    if (quick) this.run('INSERT INTO quick_jobs VALUES (?)',id);
    // Only pre-upgrade jobs without a grant can reset their budget on renewal.
    this.run('INSERT INTO job_limits VALUES (?,?)', id, handoffs);
    this.run(`INSERT INTO jobs(id,origin,target,goal,created,expires,updated,diagnostic,left_count)
      VALUES(?,?,?,?,?,?,?,?,?)`, id, origin, target, goal, now, now + minutes * 60000, now, +diagnostic, handoffs);
    this.run('INSERT INTO seen VALUES (?,?)', id, fingerprint(target, goal));
    return this.get(id);
  }
  // Peek does not consume a job. A worker persists the offer locally before claim.
  #eligible(sql,...args) {
    for(const row of this.db.prepare(sql).iterate(...args)){
      if(this.matches && !this.matches(row.id))continue;
      if(!this.jobs.relay(row.id))return row;
      if(row.target==='mac' && !this.macRelay?.())continue;
      return {...row,relay:true};
    }
    return null;
  }
  offer(target, lane = 'any') {
    requireThat(device(target) && ['any','work','diagnostic','quick'].includes(lane));
    if (target === 'mac' && !this.macPaired()) return null;
    const now = this.now();
    // A completed result with an unknown delivery receipt is not a running operation.
    // Only an explicit diagnostic request can pass an unresolved execution.
    const blocker=lane==='diagnostic'?null:this.blocker(target,now);
    if (blocker?.status==='review') return null;
    if (lane==='quick') {
      if (target!=='mac' || this.one("SELECT 1 FROM jobs WHERE id IN quick_jobs AND state='running'")) return null;
      return this.#eligible(`SELECT id,goal,target,note,step,left_count,expires,diagnostic,1 AS quick FROM jobs
        WHERE id IN quick_jobs AND target='mac' AND state='queued' AND expires>? ORDER BY created,rowid`,now);
    }
    if (blocker) return null;
    const probeBusy = this.one("SELECT 1 FROM jobs WHERE target=? AND diagnostic=1 AND state='running'", target);
    if (lane === 'diagnostic' && probeBusy) return null;
    const first = lane === 'diagnostic' ? 1 : 0;
    const last = lane === 'work' || probeBusy ? 0 : 1;
    return this.#eligible(`SELECT id,goal,target,note,step,left_count,expires,diagnostic FROM jobs
      WHERE target=? AND state='queued' AND expires>? AND id NOT IN quick_jobs AND diagnostic BETWEEN ? AND ?
        AND ${dependencyReady}
      ORDER BY created,rowid`, target, now, first, last);
  }
  transition(target, data) { return this.#apply(target, data, false); }
  // Only terminal reports can be retried. A duplicate claim can never authorize more work.
  submit(target, data) {
    requireThat(isTerminal(data.op));
    return this.#apply(target, data, true);
  }
  #apply(target, { id, step, op, text, artifact, lane = 'any', fileV1 }, record) {
    requireThat(device(target) && Number.isSafeInteger(step));
    return this.tx(() => {
      const j = this.get(id), now = this.now();
      requireThat(j && j.state !== 'cancelled', 'stale');
      let outcome = record && Object.hasOwn(outcomes,op) ? op : null;
      let result;
      const quick=this.quick(id);
      if (quick) requireThat(!artifact && op!=='handoff');
      if (outcome) {
        requireThat(!j.diagnostic && validText(text) && artifact === undefined);
      } else if (op === 'finish') {
        requireThat(validText(text, 4000) && (!artifact || (!j.diagnostic && target === 'mac')));
        result = JSON.stringify({ text, artifact });
        requireThat(Buffer.byteLength(result) <= 15000);
      } else if (op === 'handoff') {
        requireThat(!j.diagnostic && validText(text) && !artifact);
      } else if (op === 'uncertain') {
        requireThat(text === undefined && artifact === undefined);
      }
      // Preserve the original report digest, including op and the full text.
      // Legacy v2 finish also needs a record to prevent an unsafe extension.
      if (!quick && !j.diagnostic && (op==='finish'||op==='handoff'||op==='needs_input') && reviewRequired(text))
        outcome='needs_review';
      // Keep the original target and step. A later pairing must never inherit this report.
      if (op==='finish' && artifact && this.requests.route(id)?.peer)outcome='needs_review';
      // A relay must report one handoff, then one final result. Never invent
      // the missing step or deliver an early finish as a completed relay.
      if((op==='handoff' || op==='finish') && this.jobs.relay(id)){
        const expected=j.left_count?'handoff':'finish';
        if(op!==expected || (op==='handoff' && !validRelaySummary(text)))outcome='needs_review';
      }
      if (!outcome && op==='handoff' && target==='server' && !this.macPaired()) outcome='unpaired';
      if (record || outcome) {
        const digest = hash(JSON.stringify([target, op, text, artifact]));
        const prior = this.one('SELECT digest FROM step_reports WHERE id=? AND step=?', id, step);
        if (prior) {
          requireThat(prior.digest === digest, 'report conflict');
          return j.state;
        }
        requireThat(j.target === target && j.step === step, 'stale');
        const late = !j.diagnostic && j.result === null &&
          ((j.state === 'running' && now >= j.expires) || j.state === 'unknown');
        this.run('INSERT INTO step_reports(id,step,digest,late_at,outcome) VALUES(?,?,?,?,?)',
          id, step, digest, late ? now : null, late ? null : outcome);
        if (late) {
          // Never write a late result to jobs.result. That would clear the execution fence.
          this.run("UPDATE jobs SET state='unknown',updated=? WHERE id=? AND state='running'", now, id);
          return 'unknown';
        }
      }
      requireThat(j.target === target && j.step === step && now < j.expires, 'stale');
      if (op === 'claim') {
        requireThat(j.state === 'queued' && this.offer(target,lane)?.id === id, 'unavailable');
        if(fileV1)this.files.bind(id,step);
        this.run("UPDATE jobs SET state='running',updated=?,progress='' WHERE id=?", now, id);
        if(!j.diagnostic)this.guard?.beforeAction();
      } else {
        requireThat(j.state === 'running', 'not running');
        if (outcome) {
          const reason=outcome==='needs_review'?reviewReason:outcome==='unpaired'?unpairedReason:outcomes[outcome];
          this.run("UPDATE jobs SET state='paused',progress=?,note=?,updated=? WHERE id=?",
            reason, outcome==='needs_review' && this.jobs.relay(id)?'':text, now, id);
        } else if (op === 'progress') {
          requireThat(validText(text, 160));
          this.run('UPDATE jobs SET progress=?,updated=? WHERE id=?', text, now, id);
        } else if (op === 'handoff') {
          const next = target === 'mac' ? 'server' : 'mac';
          const mark = fingerprint(next, text);
          const repeated = this.one('SELECT 1 FROM seen WHERE id=? AND mark=?', id, mark);
          if (!j.left_count || repeated) {
            this.run("UPDATE jobs SET state='paused',progress=?,note=?,updated=? WHERE id=?",
              repeated ? '重复交接' : '交接次数已用完', text, now, id);
          } else {
            this.run('INSERT INTO seen VALUES (?,?)', id, mark);
            this.run(`UPDATE jobs SET target=?,note=?,step=step+1,left_count=left_count-1,
              state='queued',progress='',updated=? WHERE id=?`, next, text, now, id);
          }
        } else if (op === 'finish') {
          if(artifact)this.files?.publish(id,step,artifact);
          this.run("UPDATE jobs SET state=?,result=?,progress='',updated=? WHERE id=?",
            j.diagnostic ? 'done' : 'ready', result, now, id);
        } else if (op === 'uncertain') {
          this.run("UPDATE jobs SET state='unknown',progress='请核对设备和回执',updated=? WHERE id=?", now, id);
        } else throw Error('invalid operation');
      }
      return this.get(id).state;
    });
  }
  #renewal(j) {
    if (!['expired','paused'].includes(j.state)) return {error:'invalid request'};
    if (this.#mixedDelivery(j)) return {error:'result needs review'};
    const outcome = j.outcome === undefined
      ? this.one('SELECT outcome FROM step_reports WHERE id=? AND step=?',j.id,j.step)?.outcome : j.outcome;
    if (outcome) return outcome==='unpaired' ? unpairedHandoff : {error:'close and resubmit'};
    const paused = j.state === 'paused';
    const target = paused ? (j.target === 'mac' ? 'server' : 'mac') : j.target;
    // Renewing an existing result resumes delivery only. No device can claim it.
    if (!j.result && target === 'mac' && !this.macPaired()) return unpairedHandoff;
    const budget = j.budget === undefined
      ? this.one('SELECT handoffs FROM job_limits WHERE id=?',j.id)?.handoffs ?? null : j.budget;
    const legacy = budget === null;
    const before = j.left_count;
    const after = legacy ? 4 : Math.min(budget,before) - Number(paused);
    if (after < 0) return {error:'handoff limit reached'};
    return {target, renewal:{before,after,legacy}};
  }
  canExtend(j) { return !!this.#renewal(j).renewal; }
  pairingIssue(j,plan=this.#renewal(j)) {
    if (plan.unpaired || (!j.result && j.target==='mac' && j.state==='queued' && !this.macPaired()))
      return unpairedReason;
  }
  control(id, step, op) {
    return this.tx(() => {
      this.sweep();
      const j = this.get(id);
      requireThat(j && j.step === step && !['sending','done','cancelled'].includes(j.state));
      if (op === 'cancel') {
        if (j.result && ['ready','expired'].includes(j.state))
          this.run("INSERT INTO delivery_failures VALUES (?,'stopped')",id);
        this.run("UPDATE jobs SET state='cancelled',updated=? WHERE id=?", this.now(), id);
      } else {
        requireThat(op === 'extend' && ['expired','paused'].includes(j.state));
        requireThat(!blockedByParent(this,id),'unavailable prerequisite');
        const {target,renewal,error} = this.#renewal(j);
        requireThat(renewal,error);
        if (!j.result && !j.diagnostic) {
          const blocker = this.blocker(target);
          if (blocker?.status==='review') throw new DispatchHeld(target,blocker.id);
        }
        const issue=this.#capacityIssue(target,j.diagnostic);
        requireThat(!issue,issue);
        this.run(`UPDATE jobs SET state=?,target=?,step=step+1,left_count=?,progress='',
          expires=?,updated=? WHERE id=?`, j.result ? 'ready' : 'queued', target, renewal.after, this.now()+this.options().extendMinutes*60000, this.now(), id);
      }
    });
  }
  #mixedDelivery(j,output=readResult(j.result)) {
    // A queued step can expire before execution. A terminal receipt for this
    // very step, however, makes a missing payload unsafe to renew as new work.
    if(j.result==null)return j.state==='ready' || (j.state==='expired' &&
      !!this.one('SELECT 1 FROM step_reports WHERE id=? AND step=? AND outcome IS NULL',j.id,j.step));
    return !output || (!j.diagnostic && !this.quick(j.id) && reviewRequired(output.text));
  }
  reserveDelivery(kind='any',allowed=()=>true) {
    return this.tx(() => {
      const now = this.now();
      // Parse the bounded active set once before selecting a lane or pairing
      // replies. A SQL json_type filter would fail the whole batch on one row.
      const ready=new Map();
      const rows=this.db.prepare("SELECT * FROM jobs WHERE state='ready' AND expires>? ORDER BY updated,rowid").all(now);
      for(const j of rows) {
        const output=readResult(j.result);
        if(!output && j.result!=null){
          // An unknown delivery with a stored result never blocks execution.
          // Preserve the exact damaged bytes and every existing receipt.
          this.run("UPDATE jobs SET state='unknown',progress=?,updated=? WHERE id=?",reviewReason,now,j.id);
          continue;
        }
        if(!this.#mixedDelivery(j,output)){
          ready.set(j.id,{row:j,output});
          continue;
        }
        // Old mixed reports and missing payloads need a non-renewable pause.
        // Never synthesize a successful finish digest for a missing payload.
        const digest=hash(JSON.stringify(output?[j.target,'finish',output.text,output.artifact]:[j.target,'missing-result']));
        this.run(`INSERT INTO step_reports(id,step,digest,outcome) VALUES(?,?,?,'needs_review')
          ON CONFLICT(id,step) DO UPDATE SET outcome='needs_review'`,j.id,j.step,digest);
        this.run("UPDATE jobs SET state='paused',progress=?,note=?,result=NULL,updated=? WHERE id=?",
          reviewReason,output?.text??'',now,j.id);
      }
      for(const {row,output} of ready.values()){
        if(kind!=='any' && (kind==='file')!==Object.hasOwn(output,'artifact'))continue;
        if(!allowed(row.id))continue;
        const peer=this.requests.route(row.id)?.peer;
        const both=ready.has(peer);
        const other=both?ready.get(peer).row:peer && this.get(peer);
        const pending=other && ['queued','running','sending'].includes(other.state);
        if(pending && now-row.updated < this.options().compareWaitSeconds*1000 && row.expires-now>60000)continue;
        if(both && !allowed(other.id))continue;
        const batch=both?[row,other]:[row];
        for(const item of batch)
          requireThat(this.run("UPDATE jobs SET state='sending',updated=? WHERE id=? AND state='ready'",now,item.id)===1);
        this.guard?.beforeAction();
        if(!peer)return row;
        const parts=batch.map(item=>(item.target==='mac'?'Mac':'服务器')+' · '+ready.get(item.id).output.text);
        if(!both)parts.push((row.target==='mac'?'服务器':'Mac')+(pending?' · 还在等待结果。':other?.state==='done'?' · 已单独回报。':' · 暂无可验证结果，请查询该端任务状态。'));
        return {...row,deliveryIds:batch.map(item=>item.id),result:JSON.stringify({text:parts.join('\n\n')})};
      }
    });
  }
  deferDelivery(ids) {
    this.tx(()=>{
      for(const id of ids)
        requireThat(this.run("UPDATE jobs SET state='ready' WHERE id=? AND state='sending'",id)===1);
    });
  }
  settle(id, receipt, issue=null) {
    this.tx(()=>{
      for(const key of Array.isArray(id)?id:[id]){
        requireThat(this.run("UPDATE jobs SET state=?,receipt=?,updated=? WHERE id=? AND state='sending'",
          receipt ? 'done' : 'unknown', receipt || null, this.now(), key) === 1);
        if (issue) {
          requireThat(!receipt && ['missing','preflight','prepare','upload','rejected'].includes(issue));
          this.run('INSERT INTO delivery_failures VALUES (?,?)',key,issue);
        }
      }
    });
  }
  fileDays(id) { return this.one('SELECT days FROM file_windows WHERE id=?',id)?.days??7; }
  recent(pin=null) {
    // A pending handoff blocks pairing. Keep a close action reachable even when
    // the ordinary window is full, including orphaned work from an older host.
    const unpaired = !this.macPaired() && this.one(`SELECT id FROM jobs j
      WHERE (target='mac' AND state IN ('queued','expired') AND result IS NULL)
        OR (target='server' AND state='paused' AND EXISTS
          (SELECT 1 FROM step_reports WHERE id=j.id AND step=j.step AND outcome='unpaired'))
      ORDER BY updated,rowid LIMIT 1`);
    // A previous device's self-check is not evidence about its replacement.
    // Keep diagnostic rows out of the normal history budget.
    return this.db.prepare(`WITH visible AS (
      SELECT rowid AS slot FROM jobs WHERE diagnostic=0 ORDER BY
        (state IN ${active} OR (state='unknown' AND result IS NULL)) DESC,
        state IN ${pending} DESC,updated DESC,rowid DESC LIMIT ?
      )
      SELECT id,step,target,goal,state,progress,expires,updated,diagnostic,result,note,left_count,
      CASE WHEN id IN relay_jobs THEN 2-left_count END AS relayStage,
      id IN quick_jobs AS quick,COALESCE(receipt<>'',0) AS receipt,
      (SELECT reason FROM delivery_failures WHERE id=j.id) AS deliveryIssue,
      (SELECT at FROM worker_contact WHERE id=j.id AND step=j.step) AS heartbeatAt,
      (SELECT late_at FROM step_reports WHERE id=j.id AND step=j.step) AS lateEvidenceAt,
      (SELECT outcome FROM step_reports WHERE id=j.id AND step=j.step) AS outcome,
      (SELECT parent FROM job_dependencies WHERE job=j.id) AS predecessor,
      EXISTS (SELECT 1 FROM job_acceptance WHERE job=j.id) AS verified,
      (SELECT handoffs FROM job_limits WHERE id=j.id) AS budget
      FROM jobs j WHERE id NOT IN retired_probes AND (rowid IN (SELECT slot FROM visible) OR id IN (?,?,?,?)
        OR rowid IN (SELECT max(rowid) FROM jobs WHERE diagnostic=1 GROUP BY target)
        OR rowid IN (SELECT max(rowid) FROM jobs WHERE diagnostic=1 AND state='done' GROUP BY target)
        OR rowid IN (SELECT max(rowid) FROM jobs WHERE diagnostic=1 AND state='done'
          AND target='mac' AND instr(result,'自检通过')>0))
      ORDER BY (state IN ${active} OR (state='unknown' AND result IS NULL)) DESC,updated DESC,rowid DESC`).all(this.options().taskHistory,
        this.blocker('mac')?.id??null,this.blocker('server')?.id??null,unpaired?.id??null,pin)
      .map(row => {
        const {note, left_count, budget, predecessor, verified, receipt, ...j} = row;
        const plan = this.#renewal(row);
        const job = dependencyView(this,predecessor,verified,{
          ...j,
          ...resultState(row),
          outcomeNote:j.outcome && j.outcome!=='unpaired' ? ownerText(note,400) : null,
          outcomeChars:j.outcome && j.outcome!=='unpaired' ? note.length : 0,
          canExtend:!!plan.renewal,
          progress:this.pairingIssue(row,plan) || j.progress
        });
        if (job.canExtend) job.renewal=plan.renewal;
        return job;
      });
  }
}
