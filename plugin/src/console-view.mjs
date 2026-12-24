// Pure projections of the owner view. Keep IDs intact until display time.
export function receiptKey(row) {
  return JSON.stringify([row.job, row.step, row.target]);
}

export function groupReceipts(history = [], blocked = []) {
  const groups = new Map();
  // The server orders the recent window by end time and insertion order.
  for (const row of history) {
    const key = receiptKey(row);
    if (!groups.has(key)) groups.set(key, {key, latest:row, rows:[], warnings:0, stopped:false});
    const group = groups.get(key);
    group.rows.push(row);
    if (receiptTone(row)==='warn') group.warnings++;
  }
  const unmatched = new Map();
  for (const row of blocked) {
    const key = receiptKey(row);
    if (groups.has(key)) groups.get(key).stopped = true;
    else unmatched.set(key, row);
  }
  return {groups:[...groups.values()], unmatched:[...unmatched.values()]};
}

// Mirrors protocol.poolCapable for receiver advertisements accepted by the host.
export function supportsMacPool(worker) {
  if (worker?.protocol !== 3 || worker.mode !== 'host' || typeof worker.version !== 'string') return false;
  const [major, minor] = worker.version.split('.').map(Number);
  return major === 2 && minor >= 6;
}

export function ordinaryJob(job) {
  return !job.quick && !job.diagnostic;
}

export function macCapacity(snapshot) {
  const {worker, paired, online} = snapshot;
  const lane = snapshot.dispatch?.mac;
  const configured = (snapshot.preferences ?? snapshot).values?.macWorkers;
  const valid = n => Number.isInteger(n) && n >= 1 && n <= 4;
  const saved = valid(configured) ? configured : null;
  const capable = supportsMacPool(worker);
  const known = worker?.protocol === 2 || (worker?.protocol === 3 &&
    ['host', 'local', 'headless'].includes(worker.mode) && /^\d+\.\d+\.\d+$/.test(worker.version));
  // Single-slot dispatch can omit both limit and running. Offline snapshots
  // can omit the receiver itself, so absence of a limit alone is inconclusive.
  const limit = valid(lane?.limit) ? lane.limit : known ? (capable ? saved : 1) : null;
  const running = Number.isInteger(lane?.running) ? lane.running :
    snapshot.jobs?.filter(j => j.target === 'mac' && ordinaryJob(j) && j.state === 'running').length ?? null;
  const connection = paired === false || paired === '' || paired === null || lane?.status === 'unpaired' ? 'unpaired' :
    online === false || lane?.status === 'offline' ? 'offline' :
    worker?.executorReady === false || lane?.status === 'waiting' ? 'waiting' :
    online && worker?.executorReady && known ? 'online' : 'unknown';
  return {saved, limit, running, connection, review:lane?.status === 'review', capable};
}

export function approvalPhase(request, isExpired, fresh, visible) {
  if (isExpired) return 'expired';
  if (request.choice) return 'receipt';
  if (!fresh) return 'stale';
  if (!request.connected) return 'offline';
  return visible ? 'review' : 'rejectOnly';
}

export function jobSection(job, lane, approval) {
  if (['done', 'cancelled'].includes(job.state)) return 'past';
  if (job.execution === 'needs_review' || job.state === 'unknown' || (lane?.status === 'review' && lane.blockerId === job.id) ||
      (job.state === 'running' && ['review', 'rejectOnly'].includes(approval))) return 'review';
  if (job.dependency?.blocked || ['paused', 'expired'].includes(job.state)) return 'paused';
  return 'active';
}

export function deliveryLabel(job) {
  const failure = {
    missing:'共享目录缺少文件', preflight:'发送前检查失败', prepare:'飞书发送准备失败',
    upload:'附件上传失败', rejected:'飞书拒绝发送', stopped:''
  }[job.deliveryIssue];
  const delivery = {
    ready:'待投递', sending:'投递中', sent:'已投递', expired:'投递已到期',
    unknown:'投递待核对', unsent:failure?'未发送（'+failure+'）':'未发送'
  }[job.delivery] || (job.deliveryUnknown?'投递待核对':'');
  return [job.accepted && '已验收', delivery, job.state==='cancelled' && '已关闭'].filter(Boolean).join(' · ');
}

export function mayExtend(job) {
  return job.canExtend !== false && (job.state === 'expired' || job.state === 'paused') &&
    job.execution !== 'needs_review' && !['needs_approval', 'needs_input', 'failed', 'needs_review'].includes(job.outcome);
}

// The preference can change after claim. Display the live decision for this step separately.
export function policySummary(row) {
  if (!row) return '';
  const reason = {
    'before-mode':'旧任务不继承新开的 Full Access', changed:'权限已切换，本步不继承新授权',
    'receipt-timeout':'设备回执超时，后续自动批准已停止',
    expired:'审批已过期', unconfirmed:'设备回执未确认', conflict:'设备回执冲突，请核对',
    rejected:'操作被拒绝', cancelled:'操作已取消', unavailable:'审批通道不可用', revoked:'后续授权已撤销'
  }[row.reason];
  const grant = row.grant && !row.active ? '等待首项回执' :
    {full:'Full Access 自动批准', step:'本步自动批准', edits:'仅自动批准常规编辑'}[row.grant];
  const routine = row.native ? '依本机 DSH 策略' : row.routine === true ? '常规读取免问' :
    row.routine === false ? '按项请求' : '读取策略未确认';
  return [reason, grant || routine].filter(Boolean).join(' · ');
}

export function dependencyLabel(job) {
  const parent = job.dependency;
  if (!parent || parent.accepted) return '';
  if (parent.blocked) return '前项无法验收';
  if (job.state !== 'queued') return '';
  if (parent.canAccept) return '待验收前项';
  if (['expired', 'paused', 'cancelled', 'unknown'].includes(parent.state)) return '前项待核对';
  return '等待前项验收';
}

export function canSelectParent(job) {
  return ordinaryJob(job) && !job.dependency?.blocked &&
    (!['paused','expired'].includes(job.state)||job.canExtend!==false||job.execution==='reported') && job.verifiable!==false && !job.accepted && !['cancelled','unknown'].includes(job.state) &&
    !['needs_review','failed','needs_approval','needs_input'].includes(job.execution);
}

// Only a server-classified cancellation can clear a receipt warning. Old
// installations didn't record individual decisions, even after an approval.
function cancellation(row) {
  return row.outcome === 'unconfirmed' && !row.decision && row.conflictAt == null && row.closure;
}

export function receiptTone(row) {
  if (row.conflictAt != null || row.expired || row.nearDeadline || ['failed','unconfirmed'].includes(row.reminder)) return 'warn';
  if (cancellation(row) === 'cancelled-before-decision') return 'neutral';
  if (['step','task'].includes(row.decision) && row.outcome === 'allowed-once' && row.grantActivated !== true)
    return row.grantActivated === false ? 'warn' : 'neutral';
  return row.outcome === 'allowed-once' && row.decision !== 'reject' && !row.decision?.startsWith('blocked-') ? 'ok' : 'warn';
}

export function receiptStatus(row) {
  if (row.conflictAt != null) return '设备回执冲突，请核对执行结果';
  if (cancellation(row) === 'cancelled-before-decision') return '任务已取消 · 本次申请未审批，无需处理';
  if (cancellation(row) === 'cancelled-legacy') return '任务已取消，无需补批 · 旧记录无法确认是否授权';
  const {outcome, decision} = row;
  const timing = (row.receiptExpired ? '设备回执超时 · ' : row.expired ? '已超时 · ' : row.nearDeadline ? '接近时限 · ' : '') +
    (row.lateAt != null ? '迟到回执 · ' : '');
  const blocked = {'blocked-unverified':'无法核对原始调用','blocked-protected':'参数含受保护内容',
    'blocked-oversize':'参数超出上限','blocked-invalid':'参数格式无效'}[decision];
  if (blocked) return timing + blocked + (outcome === 'rejected' ? ' · 系统拒绝，无需审批' :
    outcome === 'allowed-once' ? ' · 设备报告允许，请核对执行结果' : ' · 系统已拦截，设备未确认拒绝');
  const scope = {step:'本步授权', task:'常规编辑授权'}[decision];
  const source = scope ? scope + (row.grantActivated === true ? '曾生效' :
    row.grantActivated === false ? '未生效' : '是否生效未知') :
    {full:'Full Access 自动批准', auto:'已自动允许', once:'已提交单次允许', reviewed:'已核对原设备并单次允许', reject:'已提交拒绝'}[decision];
  if (outcome === 'allowed-once') {
    if (decision === 'reject') return timing + '已提交拒绝，但设备报告允许，请核对执行结果';
    if (scope) return timing + '已允许一次 · ' + source + (row.receiptExpired ? '，请核对执行结果' : '');
    return timing + (decision === 'once' || !source ? '已允许一次' : source);
  }
  const result = {rejected:'已拒绝', cancelled:'审批已撤销', unavailable:'审批不可用'}[outcome];
  if (result) return timing + (source && decision !== 'reject' ? source + ' · 设备' : '') + result;
  const note = source ? source + '，设备未确认结果' : '审批已结束，设备未确认结果';
  return timing + note + ' · 无法补批，请核对执行结果';
}
