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
    if (row.outcome !== 'allowed-once' || row.expired || row.nearDeadline || row.reminder === 'failed') {
      group.warnings++;
    }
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
  if (job.state === 'unknown' || (lane?.status === 'review' && lane.blockerId === job.id) ||
      (job.state === 'running' && ['review', 'rejectOnly'].includes(approval))) return 'review';
  if (['paused', 'expired'].includes(job.state)) return 'paused';
  return 'active';
}

export function mayExtend(job) {
  return job.canExtend !== false && (job.state === 'expired' || job.state === 'paused') &&
    !['needs_approval', 'needs_input', 'failed'].includes(job.outcome);
}
