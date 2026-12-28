import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {answer} from '../src/agent.mjs';
import {Queue,hash} from '../src/persistence/queue.mjs';
import {acceptParent} from '../src/domain/dependencies.mjs';
import {reviewRequired,resultState} from '../src/domain/results.mjs';
import {jobSection,mayExtend} from '../src/console-view.mjs';
import {describe} from '../src/control.mjs';
import {host} from '../src/host.mjs';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

function start(t,extra={}) {
  const q=new Queue(':memory:');
  t.after(()=>q.close());
  const id=randomUUID().replaceAll('-',''),step=0;
  q.create({id,target:'mac',goal:'check result',...extra});
  q.transition('mac',{id,step,op:'claim',lane:extra.quick?'quick':'any'});
  return {q,id,step,row:()=>q.recent()[0]};
}

test('tool results accept one complete envelope only, preserving questions and legitimate media',()=>{
  for (const op of ['finish','handoff','needs_input','needs_approval','failed']) {
    const result={op,text:'工作记录'};
    const raw=JSON.stringify(result);
    assert.deepEqual(answer(raw),result);
    assert.deepEqual(answer('```json\n'+raw+'\n```'),result);
    for (const mixed of ['报告\n'+raw,raw+'。',raw+'\n'+raw,'```json\n'+raw,raw+'\n```']) {
      const actual=answer(mixed);
      assert.equal(actual.op,'needs_input');
      assert.equal(reviewRequired(actual.text),true);
      assert.equal(actual.filename,undefined);
    }
  }
  const file={op:'finish',text:'已导出',filename:'photo.png'};
  assert.deepEqual(answer(JSON.stringify(file)),file);
  assert.equal(answer('说明 '+JSON.stringify(file)).filename,undefined);
  assert.equal(answer('哪一个文件？').text,'哪一个文件？');
  assert.equal(answer('没有完成').op,'needs_input');
  assert.equal(answer('x'.repeat(4000)).text.length<=2800,true);
});

test('a question mark cannot override an explicit finish or bypass review',t=>{
  for(const text of ['推荐标题是：今天吃什么？','Is this the title?','字'.repeat(3999)+'？']){
    const result={op:'finish',text},raw=JSON.stringify(result);
    assert.deepEqual(answer(raw),result);
    assert.equal(answer(raw,{relay:true,left_count:1}).op,'needs_input');
    const {q,id,step,row}=start(t);
    q.submit('mac',{id,step,...answer(raw)});
    assert.equal(row().delivery,'ready');
  }
  assert.deepEqual(answer('需要哪份材料？'),{op:'needs_input',text:'需要哪份材料？'});
  const mixed=answer(JSON.stringify({op:'finish',text:'{"op":"failed"}？'}));
  assert.equal(mixed.op,'needs_input');
  assert.ok(reviewRequired(mixed.text));
  assert.throws(()=>answer('{"op":"finish","text":"\\u0070assword=throwaway?"}'),/sensitive/);
});

test('unstructured answers pause, never deliver, and remain protected after duplicate reports',t=>{
  const {q,id,step,row}=start(t);
  const report={id,step,...answer('安装暂时中断')};
  assert.equal(q.submit('mac',report),'paused');
  assert.equal(q.submit('mac',report),'paused');
  assert.equal(row().execution,'needs_review');
  assert.equal(row().delivery,'none');
  assert.equal(row().verification,'none');
  assert.equal(jobSection(row()),'review');
  assert.equal(mayExtend(row()),false);
  assert.match(row().outcomeNote,/安装暂时中断/);
  assert.equal(q.reserveDelivery(),undefined);
  assert.throws(()=>q.control(id,step,'extend'));
  assert.throws(()=>q.submit('mac',{...report,text:'changed'}),/report conflict/);
});

test('old receivers sending mixed finish cannot trigger success, handoff, extension or replay',t=>{
  for (const method of ['transition','submit']) {
    for (const text of ['旧记录\n{"op":"needs_approval","text":"停止"}','未完成，请核对。无法继续',
      '错误\n{"op": "failed","text":"失败"}','说明\n{"op":"handoff","text":"设备变更"}']) {
      const {q,id,step,row}=start(t);
      const report={id,step,op:'finish',text};
      assert.equal(q[method]('mac',report),'paused');
      assert.equal(q[method]('mac',report),'paused');
      assert.equal(q.one('SELECT count(*) n FROM step_reports').n,1);
      assert.equal(row().execution,'needs_review');
      assert.equal(row().target,'mac');
      assert.equal(row().step,step);
      assert.equal(row().canExtend,false);
      assert.throws(()=>q.control(id,step,'extend'));
      assert.equal(q.reserveDelivery(),undefined);
    }
  }
});

test('quick replies may quote status examples. Diagnostics have no message delivery',t=>{
  for (const extra of [{quick:true,handoffs:0},{diagnostic:true,goal:'连接检查'}]) {
    const {q,id,step,row}=start(t,extra);
    q.submit('mac',{id,step,op:'finish',text:'示例 {"op":"failed"}'});
    assert.equal(row().execution,'reported');
    assert.equal(row().verification,'none');
    assert.equal(row().delivery,extra.quick?'ready':'none');
  }
});

test('reported result, independent acceptance and message delivery have separate states',t=>{
  for (const receipt of ['sent',null]) {
    const {q,id,step,row}=start(t);
    q.submit('mac',{id,step,op:'finish',text:'已提交'});
    assert.equal(row().delivery,'ready');
    q.reserveDelivery();
    assert.equal(row().delivery,'sending');
    q.settle(id,receipt);
    assert.equal(row().delivery,receipt?'sent':'unknown');
    assert.equal(row().execution,'reported');
    assert.equal(row().verification,'pending');
    assert.equal(q.blocker('mac'),null);
  }
  const {q,id,step,row}=start(t);
  q.submit('mac',{id,step,op:'uncertain'});
  assert.equal(row().delivery,'none');
  assert.equal(row().execution,'unknown');
  assert.equal(q.blocker('mac').status,'review');
});

test('historical done plus a matching digest does not certify an ambiguous result or resend it',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'room-results-')),db=join(dir,'queue.sqlite');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const q=new Queue(db);
  const id='f'.repeat(32), text='实际未执行。\n{"op":"needs_approval","text":"请核对"}';
  q.set('principal',hash('owner'));
  q.create({id,target:'mac',goal:'verify'});
  q.run("UPDATE jobs SET state='done',result=?,receipt='ack' WHERE id=?",JSON.stringify({text}),id);
  q.run('INSERT INTO step_reports(id,step,digest) VALUES(?,0,?)',id,hash(JSON.stringify(['mac','finish',text,null])));
  const before=q.get(id);
  q.close();
  let sends=0;
  const room=host({db,principal:()=>'owner',capacity:()=>({pauseBackground:true}),send:()=>{sends++}});
  try {
    await new Promise(setImmediate);
    const snapshot=room.state();
    const [j]=snapshot.jobs;
    assert.equal(j.state,'done');
    assert.equal(j.execution,'needs_review');
    assert.equal(j.delivery,'sent');
    assert.match(room.inspect(id),/结果待核对，已投递/);
    assert.match(describe(snapshot),/结果待核对，已投递/);
    assert.equal(sends,0);
  } finally {room.close()}
  const again=new Queue(db);
  try {assert.deepEqual(again.get(id),before)} finally {again.close()}
});

test('invalid tool envelopes ask for review without blocking unrelated work',t=>{
  for (const raw of ['','null','{}','[]','"text"', '{"op":"create","text":"x"}',
    '{"op":"failed","op":"finish","text":"x"}','{"op":"finish","text":null,"text":"x"}',
    '{"op":"finish","text":"done","error":true}','{"op":"finish","text":"done","filename":12}',
    '{"op":"handoff","text":"next","filename":"x.jpg"}', '{"op":"finish","text":{}}']) {
    const parsed=answer(raw);
    assert.equal(parsed.op,'needs_input');
    assert.equal(reviewRequired(parsed.text),true);
  }
  const {q,id,step,row}=start(t);
  assert.equal(q.submit('mac',{id,step,...answer('{"op":"unknown","text":"x"}')}),'paused');
  assert.equal(row().execution,'needs_review');
  assert.equal(q.blocker('mac'),null);
  assert.throws(()=>answer('{"op":"finish","text":"\\u0070assword=throwaway"}'),/sensitive/);
});

test('legacy ambiguous deliverables cannot resume or hide an unrelated ready reply',t=>{
  for (const state of ['expired','ready']) {
    const {q,id,step,row}=start(t);
    const text='旧升级结果 {"op":"needs_approval","text":"操作受阻"}';
    const result=JSON.stringify({text});
    q.run('UPDATE jobs SET state=?,result=?,updated=1 WHERE id=?',state,result,id);
    if (state==='expired') {
      assert.equal(row().canExtend,false);
      assert.throws(()=>q.control(id,step,'extend'),/review/);
      assert.equal(q.reserveDelivery(),undefined);
      assert.equal(q.get(id).result,result);
    } else {
      q.run('INSERT INTO step_reports(id,step,digest) VALUES(?,0,?)',id,hash(JSON.stringify(['mac','finish',text,null])));
      const other=randomUUID().replaceAll('-','');
      q.create({id:other,target:'mac',goal:'unrelated'});
      q.transition('mac',{id:other,step,op:'claim'});
      q.submit('mac',{id:other,step,op:'finish',text:'done'});
      assert.equal(q.reserveDelivery().id,other);
      assert.equal(q.get(id).state,'paused');
      assert.equal(q.submit('mac',{id,step,op:'finish',text}),'paused');
      assert.throws(()=>q.control(id,step,'extend'));
      assert.equal(q.reserveDelivery(),undefined);
    }
    assert.equal(q.recent().find(j=>j.id===id).execution,'needs_review');
  }
});

test('delivery extension reuses the matching execution receipt without rerunning the step',t=>{
  const dir=mkdtempSync(join(tmpdir(),'room-renewal-')),db=join(dir,'queue.sqlite');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const id='c'.repeat(32),q=new Queue(db);
  q.set('principal',hash('owner'));
  q.create({id,target:'mac',goal:'check delivery'});
  q.transition('mac',{id,step:0,op:'claim'});
  q.submit('mac',{id,step:0,op:'finish',text:'computed once'});
  q.run('UPDATE jobs SET expires=0 WHERE id=?',id);
  q.control(id,0,'extend');
  assert.equal(q.get(id).step,1);
  assert.equal(q.reserveDelivery().id,id);
  q.settle(id,'ack');
  q.close();
  const room=host({db,principal:()=>'owner',capacity:()=>({pauseBackground:true})});
  try {
    assert.match(room.inspect(id),/回执一致，已投递。仅核对回执.*\ncomputed once/);
  } finally {room.close()}
});

test('the owner and Feishu see which prerequisite is holding an unclaimed job',t=>{
  const room=host({db:':memory:',principal:()=>'owner',capacity:()=>({pauseBackground:true})});
  t.after(()=>room.close());
  const a=room.create({id:'first',target:'server',goal:'check'});
  const b=room.create({id:'second',target:'server',goal:'export',after:a.id});
  const waits='等待前项验收 '+a.id.slice(0,8);
  assert.ok(room.inspect(b.id).includes(waits));
  assert.ok(describe(room.state()).includes(waits));
});

test('legacy mixed handoff never dispatches the embedded intervention on the other device',t=>{
  for(const method of ['transition','submit']){
    const {q,id,step,row}=start(t);
    const report={id,step,op:'handoff',text:'前一操作受阻。\n{"op":"needs_approval","text":"未获批准"}'};
    assert.equal(q[method]('mac',report),'paused');
    assert.equal(q[method]('mac',report),'paused');
    assert.equal(row().execution,'needs_review');
    assert.equal(row().target,'mac');
    assert.equal(q.offer('server','work'),null);
    assert.throws(()=>q.control(id,step,'extend'));
  }
});

test('acceptance survives closing uncertain delivery and restart without a resend',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'room-accept-')),db=join(dir,'queue.sqlite');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const q=new Queue(db),id='d'.repeat(32),child='e'.repeat(32);
  q.set('principal',hash('owner'));
  q.create({id,target:'mac',goal:'report'});
  q.create({id:child,target:'server',goal:'build',after:id});
  q.transition('mac',{id,step:0,op:'claim'});
  q.submit('mac',{id,step:0,op:'finish',text:'accepted report'});
  q.reserveDelivery();
  q.settle(id,null);
  const d=q.recent().find(j=>j.id===child).dependency;
  acceptParent(q,{op:'accept',id:randomUUID(),step:d.step,check:true,value:{job:id,digest:d.digest}});
  q.control(id,0,'cancel');
  q.run('UPDATE jobs SET updated=0 WHERE id=?',child);
  assert.equal(q.offer('server','work').id,child);
  // Simulate an old database with no stage information.
  q.db.exec('DROP TABLE delivery_failures');
  q.close();
  let attempts=0;
  const room=host({db,principal:()=>'owner',capacity:()=>({pauseBackground:true}),send:()=>{attempts++}});
  try {
    await new Promise(setImmediate);
    const snapshot=room.state(),row=snapshot.jobs.find(j=>j.id===id);
    assert.equal(row.execution,'reported');
    assert.equal(row.accepted,true);
    assert.equal(row.delivery,'unknown');
    assert.equal(row.deliveryUnknown,true);
    assert.equal(row.state,'cancelled');
    assert.equal(snapshot.jobs.find(j=>j.id===child).dependency.accepted,true);
    for(const value of [room.inspect(id),describe(snapshot)]){
      for(const label of ['已验收','投递待核对','已关闭'])assert.ok(value.includes(label),value);
    }
    assert.equal(attempts,0);
  } finally {room.close()}
});

test('known non-delivery survives closing and restart and expires with the task',t=>{
  const dir=mkdtempSync(join(tmpdir(),'room-unsent-')),db=join(dir,'queue.sqlite');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const q=new Queue(db);
  for(const [id,issue] of [['a'.repeat(32),'missing'],['b'.repeat(32),'stopped']]){
    q.create({id,target:'mac',goal:'deliver'});
    q.transition('mac',{id,step:0,op:'claim'});
    q.submit('mac',{id,step:0,op:'finish',text:'done'});
    if(issue!=='stopped'){
      q.reserveDelivery();
      q.settle(id,null,issue);
      assert.throws(()=>q.control(id,0,'extend'));
    }
    q.control(id,0,'cancel');
  }
  q.close();
  const again=new Queue(db);
  t.after(()=>again.close());
  again.recover();
  assert.equal(again.reserveDelivery(),undefined);
  const jobs=again.recent();
  assert.deepEqual(jobs.map(j=>j.deliveryIssue).sort(),['missing','stopped']);
  for(const j of jobs){
    assert.equal(j.delivery,'unsent');
    assert.equal(j.deliveryUnknown,false);
    assert.equal(j.state,'cancelled');
    assert.equal(j.canExtend,false);
  }
  again.run('UPDATE jobs SET updated=0');
  again.sweep();
  assert.equal(again.one('SELECT COUNT(*) AS n FROM delivery_failures').n,0);
});

test('delivery requires a recorded receipt even for a completed job',t=>{
  const {q,id,step,row}=start(t);
  q.submit('mac',{id,step,op:'finish',text:'done'});
  q.reserveDelivery();q.settle(id,'private-receipt-id');
  assert.equal(row().delivery,'sent');
  assert.equal(Object.hasOwn(row(),'receipt'),false);
  assert.equal(resultState({state:'done',result:q.get(id).result}).delivery,'unknown');
  q.run('UPDATE jobs SET receipt=NULL WHERE id=?',id);
  assert.equal(row().deliveryUnknown,true);
  assert.equal(q.reserveDelivery(),undefined);
});
