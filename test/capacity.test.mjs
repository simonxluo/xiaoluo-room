import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCapacity, sampleLinux } from '../src/server/capacity.mjs';

const linux = {
  platform: 'linux', memory: () => 1024 ** 3, parallelism: () => 2, load: () => [0.5, 8, 16]
};
const snapshot = stats => createCapacity({sample: () => stats})();

test('Linux uses MemAvailable, ten-second PSI some, one-minute load and process headroom', () => {
  const files = {
    '/proc/meminfo': 'MemFree:   8192 kB\nMemAvailable:  524288 kB\nCached: 65536 kB\n',
    '/proc/pressure/cpu': 'some avg10=10.25 avg60=70.22 avg300=50.03 total=17000\n',
    '/proc/pressure/memory': 'some avg10=0.01 avg60=5.18 avg300=0.10 total=900\nfull avg10=0.00\n'
  };
  const paths = [];
  const read = path => { paths.push(path); return files[path]; };
  const status = snapshot(sampleLinux({...linux,read}));
  assert.deepEqual(status, {
    availableMiB: 512, cpuPressurePct: 10.25, memoryPressurePct: 0.01,
    loadPerCpu: 0.25, level: 'normal', pauseBackground: false
  });
  assert.deepEqual(paths.sort(), Object.keys(files).sort());
  assert.equal(snapshot(sampleLinux({...linux,read,memory:()=>300 * 1024 ** 2})).level, 'limited');
  assert.equal(snapshot(sampleLinux({...linux,read,memory:()=>0})).level, 'critical');
});

test('PSI is optional and invalid fields never reach the caller', () => {
  const stats = sampleLinux({...linux, read: path => {
    if (path === '/proc/meminfo') return 'MemAvailable: 524288 kB';
    if (path === '/proc/pressure/cpu') return 'full avg10=30.00\nsome avg10=900.00';
    throw Error('missing');
  }});
  const status = snapshot({...stats, extra:'unused'});
  assert.equal(status.level, 'normal');
  assert.equal(status.cpuPressurePct, null);
  assert.equal(status.memoryPressurePct, null);
  assert.equal('extra' in status, false);
  assert.equal(snapshot({availableMiB: -1, loadPerCpu: Infinity}).level, 'unknown');
  assert.equal(snapshot({availableMiB: NaN, cpuPressurePct: 75}).level, 'critical');
  assert.equal(snapshot(sampleLinux({...linux,read:()=> 'MemFree: 4096 kB'})).level, 'unknown');
});

test('unsupported systems avoid procfs entirely and retain the normal single-slot policy', () => {
  let calls = 0;
  const sideEffect = () => { calls++; };
  const result = snapshot(sampleLinux({
    platform: 'darwin', read: sideEffect, memory: sideEffect, parallelism: sideEffect, load: sideEffect
  }));
  assert.equal(calls, 0);
  assert.equal(result.level, 'unknown');
  assert.equal(result.availableMiB, null);
  assert.equal(result.pauseBackground, false);
});

test('each pressure signal independently pauses admission at its threshold', () => {
  for (const [field,normal,limited,critical] of [
    ['availableMiB',385,384,256], ['loadPerCpu',0.99,1,1.5],
    ['cpuPressurePct',19.99,20,50], ['memoryPressurePct',0.99,1,5]
  ]) {
    for (const [level,value] of Object.entries({normal,limited,critical})) {
      const stats = snapshot({availableMiB:512, [field]:value});
      assert.equal(stats.level, level, field);
      assert.equal(stats.pauseBackground, level !== 'normal');
    }
  }
});

test('cache is lazy, immutable and expires after five seconds', () => {
  let time = 0, samples = 0;
  const capacity = createCapacity({now:()=>time, sample:()=>({availableMiB: ++samples === 1 ? 512 : 128})});
  assert.equal(samples, 0);
  const first = capacity();
  assert.equal(first.level, 'normal');
  assert.throws(()=> { first.level = 'critical'; }, TypeError);
  time = 4999;
  assert.equal(capacity(), first);
  assert.equal(samples, 1);
  time++;
  assert.equal(capacity().level, 'critical');
  assert.equal(samples, 2);
});

test('recovery needs at least 30s of healthy samples and restarts after partial recovery or error', () => {
  let time = 0, stats = {availableMiB:200};
  const capacity = createCapacity({now:()=>time,cacheMs:0,sample:()=>{
    if (!stats) throw Error('unavailable');
    return stats;
  }});
  assert.equal(capacity().level, 'critical');
  for (const partial of [
    {availableMiB:447}, {cpuPressurePct:10}, {memoryPressurePct:0.5}, {loadPerCpu:0.75}, null
  ]) {
    stats = {availableMiB:448};
    assert.equal(capacity().level, 'limited');
    time += 29999;
    assert.equal(capacity().pauseBackground, true);
    time++;
    stats = partial && {availableMiB:512, ...partial};
    assert.equal(capacity().level, partial ? 'limited' : 'unknown');
    assert.equal(capacity().pauseBackground, true);
  }
  stats = {availableMiB:448, cpuPressurePct:9, memoryPressurePct:0.49, loadPerCpu:0.74};
  assert.equal(capacity().pauseBackground, true);
  time += 30000;
  assert.equal(capacity().level, 'normal');
  assert.equal(capacity().pauseBackground, false);
});
