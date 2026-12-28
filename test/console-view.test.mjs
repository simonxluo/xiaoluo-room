import {test} from 'node:test';
import assert from 'node:assert/strict';
import {approvalPhase, groupReceipts, jobSection, macCapacity, mayExtend, supportsMacPool} from '../src/console-view.mjs';
import {capabilities, hello, poolCapable, protocol, workerVersion} from '../src/protocol.mjs';

test('group the recent window by full job, step and target, preserving server order', () => {
  const a = {job:'a'.repeat(32), step:0, target:'mac', outcome:'allowed-once', decision:'auto'};
  const rows = Array.from({length:21}, (_, i) => ({...a, ended:100-i}));
  Object.assign(rows[1], {decision:'task'});
  Object.assign(rows[2], {outcome:'rejected', expired:true, reminder:'failed'});
  Object.assign(rows[3], {outcome:'unconfirmed'});
  Object.assign(rows[4], {outcome:'rejected', nearDeadline:true});
  Object.assign(rows[5], {reminder:'failed'});
  const other = [{...a, job:'a'.repeat(31)+'b'}, {...a, step:1}, {...a, target:'server'}];
  const orphan = {...a, step:2};
  const {groups, unmatched} = groupReceipts([rows[0], ...other, ...rows.slice(1)], [a, orphan, orphan]);
  assert.deepEqual(groups.map(g => g.latest), [rows[0], ...other]);
  assert.deepEqual(groups[0].rows, rows);
  assert.equal(groups[0].warnings, 4);
  assert.deepEqual(groups.map(g => g.stopped), [true, false, false, false]);
  assert.deepEqual(unmatched, [orphan]);
  assert.deepEqual(groupReceipts(), {groups:[], unmatched:[]});
});

test('browser and Host limit pooling to supported Host advertisements', () => {
  for (const [version,supported] of [['1.9.0',false],['2.15.99',false],['2.16.0',false],['2.17.0',false],
    [workerVersion,true],['2.100.9',true],['3.16.0',false]]) {
    for (const mode of ['host', 'headless', 'local']) {
      for (const ready of ['waiting', 'ready']) {
        const worker = capabilities('xl'+protocol+'/'+version+'/'+mode+'/'+ready);
        assert.ok(worker);
        assert.equal(poolCapable(worker), supported && mode==='host');
        assert.equal(supportsMacPool(worker), poolCapable(worker));
      }
    }
  }
  for (const worker of [null, {protocol:2, mode:'host', version:workerVersion},
    {protocol:protocol+1, mode:'host', version:workerVersion}]) {
    assert.equal(poolCapable(worker), false);
    assert.equal(supportsMacPool(worker), poolCapable(worker));
  }
});

test('saved capacity, effective limit, connection and dispatch review are independent', () => {
  const values = {macWorkers:2};
  const worker = capabilities(hello('host',true));
  const room = {paired:true, online:true, worker, values};
  for (const macWorkers of [1,2,3,4]) {
    const view = macCapacity({...room, values:{macWorkers}});
    assert.equal(view.saved, macWorkers);
    assert.equal(view.limit, macWorkers);
    assert.equal(view.running, null);
  }
  for (const mode of ['local','headless']) {
    const view = macCapacity({...room, worker:capabilities(hello(mode,true)), dispatch:{mac:{status:'ready'}}});
    assert.equal(view.saved, 2);
    assert.equal(view.limit, 1);
  }
  const unknown = macCapacity({...room,worker:{...worker,version:'2.15.99'}});
  assert.equal(unknown.limit, null);
  assert.equal(unknown.connection, 'unknown');
  const absent = macCapacity({values, online:false, paired:false});
  assert.equal(absent.connection, 'unpaired');
  assert.equal(absent.limit, null);
  const offline = macCapacity({online:false, paired:true, preferences:{values}, dispatch:{mac:{status:'review'}}});
  assert.equal(offline.connection, 'offline');
  assert.equal(offline.limit, null);
  assert.equal(offline.review, true);
  const waiting = macCapacity({...room, worker:{...worker, executorReady:false}});
  assert.equal(waiting.connection, 'waiting');
  assert.equal(waiting.limit, 2);
  assert.equal(macCapacity({}).saved, null);
  assert.equal(macCapacity({}).limit, null);
});

test('use dispatch counters when present and exclude quick jobs and diagnostics from fallback counts', () => {
  const job = {state:'running', target:'mac'};
  const jobs = [job, {...job, target:'server'}, {...job, state:'queued'}, {...job, quick:1}, {...job, diagnostic:1}];
  assert.equal(macCapacity({jobs}).running, 1);
  const dispatch = {mac:{status:'running', running:3, limit:2}};
  const view = macCapacity({jobs, dispatch});
  assert.equal(view.limit, 2);
  assert.equal(view.running, 3);
  assert.equal(view.review, false);
});

test('only a connected current request or actual uncertainty needs review', () => {
  const job = {id:'a', state:'running', progress:'waiting'};
  const request = {connected:true};
  assert.equal(jobSection(job), 'active');
  assert.equal(jobSection(job, {status:'running', blockerId:job.id}), 'active');
  assert.equal(jobSection(job, {status:'review', blockerId:job.id}), 'review');
  assert.equal(jobSection(job, {status:'review', blockerId:'b'}), 'active');
  for (const [row, expired, fresh, visible, expected] of [
    [request, false, true, true, 'review'],
    [request, false, true, false, 'rejectOnly'],
    [request, true, true, true, 'expired'],
    [request, false, false, true, 'stale'],
    [{connected:false}, false, true, true, 'offline'],
    [{...request, choice:'rejected'}, false, true, true, 'receipt']
  ]) {
    const phase = approvalPhase(row, expired, fresh, visible);
    assert.equal(phase, expected);
    assert.equal(jobSection(job, null, phase), ['review','rejectOnly'].includes(expected) ? 'review' : 'active');
  }
  for (const deliveryUnknown of [true, false]) assert.equal(jobSection({state:'unknown', deliveryUnknown}), 'review');
  for (const state of ['paused', 'expired']) assert.equal(jobSection({state}), 'paused');
  for (const state of ['done', 'cancelled']) assert.equal(jobSection({state}), 'past');
});

test('terminal reports cannot be extended even on older snapshots', () => {
  for (const outcome of ['needs_approval', 'needs_input', 'failed']) {
    assert.equal(mayExtend({state:'paused', outcome}), false);
    assert.equal(mayExtend({state:'paused', outcome, canExtend:true}), false);
  }
  assert.equal(mayExtend({state:'paused', canExtend:false}), false);
  assert.equal(mayExtend({state:'paused'}), true);
  assert.equal(mayExtend({state:'expired'}), true);
  assert.equal(mayExtend({state:'done'}), false);
});

test('effective policy and dependency status stay separate from owner defaults and delivery', async()=>{
  const {policySummary, dependencyLabel,canSelectParent}=await import('../src/console-view.mjs');
  assert.equal(policySummary(), '');
  assert.match(policySummary({native:true}),/本机 DSH/);
  assert.equal(canSelectParent({state:'done',verifiable:false}),false);
  assert.match(policySummary({grant:'step',active:false} ),/回执/);
  assert.match(policySummary({grant:'full',active:true}),/Full Access/);
  assert.match(policySummary({reason:'unconfirmed',routine:false}),/未确认.*按项/);
  assert.match(policySummary({reason:'conflict',routine:true}),/冲突.*常规读取/);
  assert.equal(dependencyLabel({state:'queued',dependency:{accepted:true}}),'');
  assert.equal(dependencyLabel({state:'queued',dependency:{state:'running'}}),'等待前项验收');
  assert.equal(dependencyLabel({state:'queued',dependency:{canAccept:true}}),'待验收前项');
  assert.equal(canSelectParent({state:'done',execution:'needs_review'}),false);
  assert.equal(canSelectParent({state:'done',execution:'reported'}),true);
  assert.equal(canSelectParent({state:'running',quick:true}),false);
});
