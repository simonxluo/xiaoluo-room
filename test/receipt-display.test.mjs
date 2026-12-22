import {test} from 'node:test';
import assert from 'node:assert/strict';
import {receiptStatus, receiptTone, groupReceipts} from '../src/console-view.mjs';

test('cancelled requests do not invite a second approval or erase uncertainty in legacy rows', () => {
  const fresh = {job:'a', step:0, target:'mac', outcome:'unconfirmed', closure:'cancelled-before-decision'};
  const legacy = {...fresh, closure:'cancelled-legacy'};
  const other = {...fresh, closure:undefined};
  assert.match(receiptStatus(fresh), /未审批，无需处理/);
  assert.equal(receiptTone(fresh), 'neutral');
  assert.match(receiptStatus(legacy), /无需补批.*无法确认是否授权/);
  assert.equal(receiptTone(legacy), 'warn');
  assert.match(receiptStatus(other), /设备未确认结果.*核对执行结果/);
  assert.equal(groupReceipts([fresh,legacy,other]).groups[0].warnings, 2);
  assert.equal(receiptTone({...fresh, reminder:'failed'}), 'warn');
});

test('conflicts, explicit decisions and missing receipts take precedence over optimistic labels', () => {
  const row = {outcome:'unconfirmed',closure:'cancelled-before-decision'};
  for (const decision of ['once','reject','task','step','auto','full']) {
    const r = {...row, decision};
    assert.match(receiptStatus(r), /设备未确认结果/);
    assert.doesNotMatch(receiptStatus(r), /无需处理/);
    assert.equal(receiptTone(r), 'warn');
  }
  assert.match(receiptStatus({...row,conflictAt:0}), /回执冲突/);
  const mismatch = {outcome:'allowed-once',decision:'reject'};
  assert.equal(receiptTone(mismatch),'warn');
  assert.match(receiptStatus(mismatch),/拒绝.*设备报告允许/);
  assert.match(receiptStatus({outcome:'allowed-once',decision:'task'}),/常规编辑/);
  assert.match(receiptStatus({outcome:'rejected',decision:'once'}),/单次允许.*设备已拒绝/);
  assert.match(receiptStatus({outcome:'unconfirmed',expired:true}),/已超时.*无法补批/);
});
