import test from 'node:test';
import assert from 'node:assert/strict';
import {Queue} from '../src/persistence/queue.mjs';
import {approvalHub} from '../src/server/approval-hub.mjs';

test('lookup beyond the global window is stable across tied timestamps, devices and steps',t=>{
  const q=new Queue(':memory:');
  const hub=approvalHub(q,{ready:()=>true});
  t.after(()=>{hub.close();q.close()});
  const id='c'.repeat(32),other=id.slice(0,-1)+'d';
  for(const job of [id,other])q.create({id:job,target:'mac',goal:'history'});
  for(let i=0;i<160;i++)q.run(`INSERT INTO approval_log(key,job,step,target,started,opened,ended,outcome)
    VALUES (?,?,?,?,0,?,200,'allowed-once')`,String(i),i<110?id:other,i===86?1:0,i===87?'server':'mac',i);
  assert.ok(hub.history().approvalHistory.every(r=>r.job===other));
  const options=q.options();q.options=()=>({...options,taskHistory:1});
  assert.deepEqual(q.recent().map(j=>j.id),[other]);
  assert.equal(q.recent(id).length,2);
  const query={job:id,step:0,target:'mac'};
  const all=[];let cursor;
  do{
    const page=hub.historyFor({...query,cursor});
    assert.ok(page.rows.length<=40);
    for(const row of page.rows){
      assert.equal(row.job,id);assert.equal(row.target,'mac');assert.equal(row.step,0);
      assert.equal(row.key,undefined);all.push(row.opened);
    }
    cursor=page.next;
  }while(cursor);
  assert.deepEqual(all,Array.from({length:110},(_,i)=>109-i).filter(i=>![86,87].includes(i)));
  assert.throws(()=>hub.historyFor({...query,job:id.slice(0,8)}));
  assert.throws(()=>hub.historyFor({...query,cursor:'bad'}));
  assert.deepEqual(hub.historyFor({...query,step:2}),{rows:[],next:null});
});
