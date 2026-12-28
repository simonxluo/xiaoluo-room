import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Queue} from '../src/persistence/queue.mjs';

const task=(n,target='mac')=>({id:n.toString(16).padStart(32,'0'),target,goal:'核对第 '+n+' 项'});
function fixture(t) {
  const q=new Queue(':memory:');
  t.after(()=>q.close());
  q.protectWrites();
  return q;
}
function ready(q,{id,target}) {
  q.transition(target,{id,step:0,op:'claim'});
  const report={id,step:0,op:'finish',text:'已核对'};
  assert.equal(q.submit(target,report),'ready');
  return report;
}

test('damaged payloads retain original evidence and do not block either delivery lane',t=>{
  for(const kind of ['any','text','file']){
    const q=fixture(t);
    const values=['{','','null','{"text":"  ","artifact":{}}'];
    const damaged=values.map((result,i)=>{
      const job=q.create(task(i+1));
      const report=ready(q,job);
      q.tx(()=>q.run('UPDATE jobs SET result=?,receipt=? WHERE id=?',result,'original',job.id));
      const record=q.one('SELECT * FROM step_reports WHERE id=?',job.id);
      return {result,report,record,id:job.id};
    });
    const text=q.create(task(8)), file=q.create(task(9));
    ready(q,text);
    ready(q,file);
    q.tx(()=>q.run('UPDATE jobs SET result=? WHERE id=?',JSON.stringify({text:'有附件',artifact:{}}),file.id));
    const first=kind==='file'?file:text,second=first===file?text:file;
    assert.equal(q.reserveDelivery(kind).id,first.id);
    if(kind!=='any')assert.equal(q.reserveDelivery(kind),undefined);
    assert.equal(q.reserveDelivery(second===file?'file':'text').id,second.id);
    for(const {id,report,result,record} of damaged){
      const row=q.get(id);
      assert.equal(row.state,'unknown');
      assert.equal(row.result,result);
      assert.equal(row.receipt,'original');
      assert.deepEqual(q.one('SELECT * FROM step_reports WHERE id=?',id),record);
      assert.equal(q.submit('mac',report),'unknown');
      assert.equal(q.recent().find(j=>j.id===id).execution,'needs_review');
      assert.throws(()=>q.control(id,0,'extend'));
    }
    assert.equal(q.reserveDelivery(),undefined);
    assert.equal(q.blocker('mac'),null);
    q.recover();
    assert.equal(q.offer('mac'),null);
    assert.equal(q.offer('server'),null);
    assert.equal(q.reserveDelivery(),undefined);
  }
});

test('expired or paused corruption cannot turn into a fresh execution, including quick work',t=>{
  for(const state of ['expired','paused'])for(const quick of [true,false]){
    const q=fixture(t);
    for(const [index,result] of ['{','', '{}'].entries()){
      const {id}=q.create({...task(index+1),quick,handoffs:0});
      q.tx(()=>q.run('UPDATE jobs SET state=?,result=? WHERE id=?',state,result,id));
      const row=q.recent().find(j=>j.id===id);
      assert.equal(row.canExtend,false);
      assert.equal(row.execution,'needs_review');
      assert.throws(()=>q.control(id,0,'extend'),/review/);
      assert.equal(q.get(id).result,result);
      assert.equal(q.get(id).state,state);
      assert.equal(q.one('SELECT 1 FROM step_reports WHERE id=?',id),undefined);
    }
  }
});

test('a missing result with prior execution stays closed to renewal; unused queued work remains renewable',t=>{
  for(const state of ['ready','expired']){
    const q=fixture(t);
    const done=q.create(task(1));
    ready(q,done);
    const prior=q.one('SELECT digest FROM step_reports WHERE id=?',done.id);
    q.tx(()=>q.run('UPDATE jobs SET state=?,result=NULL WHERE id=?',state,done.id));
    assert.equal(q.reserveDelivery(),undefined);
    assert.equal(q.blocker('mac'),null);
    assert.throws(()=>q.control(done.id,0,'extend'));
    assert.deepEqual(q.one('SELECT digest FROM step_reports WHERE id=?',done.id),prior);
    assert.equal(q.get(done.id).result,null);
    const unused=q.create(task(2));
    q.tx(()=>q.run('UPDATE jobs SET expires=0 WHERE id=?',unused.id));
    q.control(unused.id,0,'extend');
    assert.equal(q.offer('mac').id,unused.id);
  }
});

test('a damaged comparison half cannot suppress the valid half or leak its raw data',t=>{
  for(const first of [true,false]){
    const q=fixture(t);
    const mac=task(1),server=task(2,'server');
    q.route([mac,server],'a'.repeat(64));
    ready(q,mac);
    ready(q,server);
    const bad=first?mac:server,good=first?server:mac;
    q.tx(()=>q.run('UPDATE jobs SET result=? WHERE id=?','{"text":"PRIVATE',bad.id));
    assert.equal(q.reserveDelivery('text',()=>false),undefined);
    const reply=q.reserveDelivery('text');
    assert.deepEqual(reply.deliveryIds,[good.id]);
    assert.match(reply.result,/已核对.*暂无可验证结果/);
    assert.doesNotMatch(reply.result,/PRIVATE/);
    assert.equal(q.reserveDelivery(),undefined);
  }
});
