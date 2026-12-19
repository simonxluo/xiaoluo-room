import { readFileSync } from 'node:fs';
import { availableParallelism, loadavg } from 'node:os';

const MiB = 1024 ** 2;
const metric = (value, max = Infinity) =>
  Number.isFinite(value) && value >= 0 && value <= max ? value : null;

// Keep procfs reads local and bounded to system-wide counters. PSI is optional.
export function sampleLinux({
  platform = process.platform, read = readFileSync, memory = process.availableMemory,
  parallelism = availableParallelism, load = loadavg
} = {}) {
  if (platform !== 'linux') return {};
  const counter = (path, pattern) => {
    try { return Number(pattern.exec(read(path, 'utf8'))?.[1]); }
    catch { return NaN; }
  };
  const pressure = resource => counter('/proc/pressure/' + resource,
    /^some[ \t]+avg10=(\d+(?:\.\d+)?)(?:\s|$)/m);
  const kib = counter('/proc/meminfo', /^MemAvailable:[ \t]+(\d+)[ \t]+kB\s*$/m);
  // Node's estimate can be lower than MemAvailable under a cgroup limit.
  let bytes = kib * 1024;
  try { bytes = Math.min(bytes, metric(memory()) ?? Infinity); } catch {}
  let loadPerCpu = null;
  try { loadPerCpu = load()[0] / parallelism(); } catch {}
  return {
    availableMiB: Math.floor(bytes / MiB), loadPerCpu,
    cpuPressurePct: pressure('cpu'), memoryPressurePct: pressure('memory')
  };
}

// One instance per host. Only gate the start of new server background work.
// No timer, external command, network access or process inventory.
export function createCapacity({
  sample = sampleLinux, now = () => performance.now(), cacheMs = 5000
} = {}) {
  let cached, sampledAt, healthySince;
  let pauseBackground = false;
  return () => {
    const time = now();
    if (cached && time >= sampledAt && time - sampledAt < cacheMs) return cached;
    if (time < sampledAt) healthySince = undefined;
    sampledAt = time;
    let stats;
    try { stats = sample(); } catch {}
    const availableMiB = metric(stats?.availableMiB);
    const cpuPressurePct = metric(stats?.cpuPressurePct, 100);
    const memoryPressurePct = metric(stats?.memoryPressurePct, 100);
    const loadPerCpu = metric(stats?.loadPerCpu);
    const mem = availableMiB ?? Infinity;
    const cpu = cpuPressurePct ?? 0;
    const pressure = memoryPressurePct ?? 0;
    const load = loadPerCpu ?? 0;
    const critical = mem <= 256 || pressure >= 5 || cpu >= 50 || load >= 1.5;
    const limited = mem <= 384 || pressure >= 1 || cpu >= 20 || load >= 1;
    const healthy = availableMiB !== null && mem >= 448 && pressure < 0.5 && cpu < 10 && load < 0.75;
    if (limited) pauseBackground = true;
    // One good reading or a failed read must not reopen a paused slot.
    if (pauseBackground && healthy) {
      healthySince ??= time;
      if (time - healthySince >= 30000) pauseBackground = false;
    } else healthySince = undefined;
    const level = critical ? 'critical' : limited ? 'limited' :
      availableMiB === null ? 'unknown' : pauseBackground ? 'limited' : 'normal';
    cached = Object.freeze({level, pauseBackground, availableMiB, cpuPressurePct, memoryPressurePct, loadPerCpu});
    return cached;
  };
}
