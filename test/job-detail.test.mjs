import test from 'node:test';
import assert from 'node:assert/strict';
import {Queue} from '../src/persistence/queue.mjs';
import {ownerService} from '../src/server/owner.mjs';

const id=n=>n.toString(16).padStart(32,'0');
function fixture(t){
  const q=new Queue(':memory:');
  t.after(()=>q.close());
  q.protectWrites();
  const owner=ownerService({q,ready:()=>true,capacity:()=>({pauseBackground:false}),options:()=>q.options(),
    receiver:{online:()=>false,worker:undefined,lastPoll:0,presence:()=>({}),current:()=>null,features:()=>({})},
    approvals:{state:()=>[],history:()=>({approvalHistory:[]})},access:{state:()=>({})},
    prefs:{state:()=>({}),values:()=>q.options()},settings:{state:()=>({})},versions:{info:()=>({})}});
  const make=(n,goal,extra={})=>q.create({id:id(n),target:'server',goal,minutes:10,handoffs:1,...extra});
  const claim=j=>q.transition('server',{id:j.id,step:q.get(j.id).step,op:'claim'});
  const submit=(j,op,text)=>q.submit('server',{id:j.id,step:q.get(j.id).step,op,text});
  return {q,owner,make,claim,submit};
}

test('the list marks omitted text and the owner reads one full goal and verified result on demand',t=>{
  const {q,owner,make,claim,submit}=fixture(t);
  const goal='写一篇长文\n'+'段'.repeat(300);
  const text='第一段\n\n'+'结'.repeat(900);
  const j=make(1,goal);
  claim(j);submit(j,'finish',text);
  const row=q.recent().find(x=>x.id===j.id);
  assert.equal(row.outcomeChars,0);
  const listed=owner.state().jobs.find(x=>x.id===j.id);
  assert.equal(listed.goal.length,96);
  assert.equal(listed.goalChars,goal.length);
  assert.equal(listed.text.length,400);
  assert.equal(listed.textChars,text.length);
  const d=owner.jobDetail(j.id);
  assert.deepEqual([d.id,d.goal,d.text,d.outcomeNote,d.outcome],[j.id,goal,text,null,null]);
});

test('a handoff note is never disclosed; only a real recorded outcome is',t=>{
  const {owner,make,claim,submit}=fixture(t);
  const j=make(2,'先在服务器整理');
  claim(j);submit(j,'handoff','交接摘要包含内部路径');
  const handed=owner.jobDetail(j.id);
  assert.equal(handed.outcomeNote,null);
  assert.doesNotMatch(JSON.stringify(handed),/交接摘要/);
  const k=make(3,'需要补充');
  claim(k);submit(k,'needs_input','请提供素材目录\n以及截止时间');
  const paused=owner.jobDetail(k.id);
  assert.equal(paused.outcome,'needs_input');
  assert.equal(paused.outcomeNote,'请提供素材目录\n以及截止时间');
  assert.equal(paused.text,null);
});

test('invalid, unknown and diagnostic ids are refused',t=>{
  const {q,owner}=fixture(t);
  q.macPaired=()=>true;
  q.create({id:id(4),target:'mac',goal:'连接检查',minutes:10,diagnostic:true,handoffs:0});
  for(const bad of [id(4),id(9),'x'.repeat(32),'../etc',null])assert.throws(()=>owner.jobDetail(bad));
});

test('unpaired handoffs, unsafe legacy text, broken attachments and archived tasks',t=>{
  const {owner,q,make,claim,submit}=fixture(t);
  q.macPaired=()=>false;
  const j=make(5,'稿'.repeat(95)+'🎨');
  claim(j);submit(j,'handoff','交接摘要内部路径');
  assert.equal(owner.jobDetail(j.id).outcomeNote,null);
  const row=owner.state().jobs.find(x=>x.id===j.id);
  assert.equal(row.outcomeNote,null);
  assert.equal(row.goal,'稿'.repeat(95));
  const k=make(6,'编辑');
  q.tx(()=>q.run("UPDATE jobs SET state='done',result=? WHERE id=?",JSON.stringify({
    text:'文'.repeat(401)+' password=invaliddummy',artifact:{original:{ext:'jpg',size:20}}}),k.id));
  const listed=owner.state().jobs.find(x=>x.id===k.id);
  assert.equal(listed.file,false);
  assert.equal(listed.text,'内容已隐藏');
  assert.equal(owner.jobDetail(k.id).text,'内容已隐藏');
  const a=make(7,'（旧记录已归档）');
  assert.throws(()=>owner.jobDetail(a.id));
});
