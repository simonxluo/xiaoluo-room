import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate as tick} from 'node:timers/promises';
import {Queue} from '../src/persistence/queue.mjs';
import {host} from '../src/host.mjs';
import {ownerService} from '../src/server/owner.mjs';
import {approvalRepository} from '../src/persistence/approval-repository.mjs';
import {bindingOf} from '../src/persistence/request-repository.mjs';
import {taskFactsText} from '../src/conversation/task-facts.mjs';
import {env} from '../src/env.mjs';

const source={chat:'oc_room',session:'one',workspace:'project'};
const binding=bindingOf(source);
const key=i=>i.toString(16).padStart(8,'0').padEnd(32,'0');
const job=(i,target='server',goal='task '+i)=>({id:key(i),goal,target,minutes:10,handoffs:2});
function fixture(t) {
  let now=Date.now(),current=source;
  const q=new Queue(':memory:',()=>now);
  t.after(()=>q.close());
  const approvals=approvalRepository(q);
  q.protectWrites();
  const room=ownerService({q,origin:()=>current,ready:()=>true});
  const facts=query=>room.taskFacts(current,query);
  const first=query=>facts(query).tasks[0].steps[0];
  const remember=(...tasks)=>q.route(tasks,binding,{rejectUnresolved:true});
  const advance=ms=>{now+=ms;};
  const claim=j=>q.transition(j.target,{id:j.id,step:j.step,op:'claim'});
  const submit=(j,op,text)=>q.submit(j.target,{id:j.id,step:j.step,op,text});
  return {q,room,advance,approvals,facts,first,remember,claim,submit,switchTo:v=>{current=v;}};
}

test('a restarted host reconstructs the bound report without replaying the task or its delivery',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'room-facts-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  let runs=0,deliveries=0;
  const options={db:join(dir,'room.sqlite'),principal:()=> 'owner',origin:()=>source,
    capacity:()=>({pauseBackground:false}),protectWrites:true,
    server:async()=>{runs++;return {op:'finish',text:'available 8 GB'};},
    send:async()=>{deliveries++;return 'private-receipt';}};
  let room=host(options);
  t.after(()=>room.close());
  const submitted=room.create({id:'feishu-om_one',target:'server',goal:'memory',origin:source});
  await tick();await tick();
  const query={prefix:submitted.id.slice(0,8).toUpperCase()};
  const before=room.taskFacts(source,query);
  assert.equal(before.status,'one');
  assert.equal(before.tasks[0].steps[0].summary,'available 8 GB');
  assert.match(taskFactsText(before),/设备已回报.*已投递.*8 GB/);
  assert.doesNotMatch(JSON.stringify(before),/private-receipt|oc_room/);
  room.close();room=host(options);
  assert.deepEqual(room.taskFacts(source,query),before);
  await tick();
  assert.deepEqual([runs,deliveries],[1,1]);
});

test('session, chat and workspace are checked before resolving any prefix or peer',t=>{
  const {q,room,switchTo,facts,remember}=fixture(t);
  const a=remember(job(1,'mac','visible'));
  const prefix=a.id.slice(0,8);
  for(const [i,field] of ['session','chat','workspace'].entries()){
    const other={...source,[field]:'other'};
    q.route([{...job(i+2,'server','other-private'),id:prefix+String(i+1).repeat(24)}],bindingOf(other),{});
    switchTo(other);
    assert.throws(()=>room.taskFacts(source),/conversation changed/);
    assert.equal(facts({prefix:a.id}).status,'none');
    switchTo(source);
    assert.equal(facts({prefix}).status,'one');
    assert.equal(facts().tasks[0].steps[0].shortId,prefix);
    assert.doesNotMatch(JSON.stringify(facts()),/other-private/);
  }
  q.create({...job(5,'server','legacy-private')});
  q.create({...job(6,'mac','连接检查'),diagnostic:true});
  assert.equal(facts({prefix:key(5)}).status,'none');
  assert.equal(facts({prefix:key(6)}).status,'none');
  assert.equal(facts().tasks.length,1);
  assert.doesNotMatch(room.inspect(prefix,source),/未找到/);
});

test('duplicates require a longer identifier, multiple requests do not imply a single current task',t=>{
  const {facts,remember}=fixture(t);
  const first=remember(job(1));
  const prefix=first.id.slice(0,8);
  remember({...job(2),id:prefix+'b'.repeat(24)});
  const conflict=facts({prefix});
  assert.equal(conflict.status,'ambiguous');
  assert.equal(conflict.tasks.length,0);
  assert.match(taskFactsText(conflict),/补充更多位/);
  assert.equal(facts({prefix:first.id}).status,'one');
  assert.equal(facts({prefix:'ff'.repeat(4)}).status,'none');
  assert.equal(facts({limit:1}).status,'many');
  assert.equal(facts({limit:1}).more,true);
  for(const query of [{prefix:'%'},{prefix:'123'},{limit:0},{limit:9},{target:'remote'}])
    assert.throws(()=>facts(query));
});

test('filter by original target across handoff and renewal, never infer the device from step parity',t=>{
  const {q,advance,first,remember,claim,submit,facts}=fixture(t);
  const a=remember(job(1,'mac'));
  claim(a);submit(a,'handoff','private handoff context');
  advance(600001);q.sweep();
  q.control(a.id,1,'extend');
  const j=first({target:'mac'});
  assert.deepEqual([j.originTarget,j.target,j.step],['mac','server',2]);
  assert.match(taskFactsText(facts()),/Mac → 服务器.*第 3 步/);
  assert.equal(facts({target:'server'}).status,'none');
  assert.doesNotMatch(JSON.stringify(facts()),/private handoff/);
});

test('comparison peers are grouped once, both IDs work and a mismatched binding is never followed',t=>{
  const {q,remember,claim,submit,facts}=fixture(t);
  const a=remember(job(1,'mac'),job(2));
  const b=q.get(key(2));
  claim(a);claim(b);submit(a,'finish','8 GB');submit(b,'finish','16 GB');
  const pair=q.reserveDelivery();
  q.settle(pair.deliveryIds,'private-receipt');
  const both=facts({limit:1});
  assert.deepEqual([both.status,both.more,both.tasks[0].comparison],['one',false,true]);
  assert.deepEqual(both.tasks[0].steps.map(j=>j.summary),['8 GB','16 GB']);
  assert.deepEqual(facts({prefix:b.id.slice(0,8)}),both);
  assert.deepEqual(facts({target:'server'}),both);
  q.tx(()=>q.run('UPDATE room_inbound SET binding=? WHERE id=?',bindingOf({...source,session:'other'}),b.id));
  assert.equal(facts().tasks[0].steps.length,1);
  assert.doesNotMatch(JSON.stringify(facts()),/16 GB/);
});

test('approval query is passive, step-specific and contains no callback or arguments',t=>{
  const {q,advance,approvals,first,remember,claim,submit}=fixture(t);
  const a=remember(job(1));
  claim(a);
  const at=q.now();
  approvals.open({...a,started:at},{key:'private-callback',args:'private-argument'},at,at+2000);
  q.db.exec('PRAGMA query_only=ON');
  assert.equal(first().approval,'pending');
  assert.doesNotMatch(JSON.stringify(first()),/private/);
  advance(3000);
  assert.equal(first().approval,'expired');
  q.db.exec('PRAGMA query_only=OFF');
  assert.equal(q.one('SELECT ended FROM approval_log').ended,null);
  submit(a,'handoff','handoff');
  assert.equal(first().approval,'none');
});

test('late evidence and closure cannot imply execution or delivery',t=>{
  const {q,advance,first,remember,claim,submit,facts}=fixture(t);
  const a=remember(job(1));
  claim(a);advance(600001);
  assert.equal(first().execution,'unknown');
  assert.equal(q.get(a.id).state,'running');
  submit(a,'finish','too late');
  assert.ok(first().lateEvidenceAt);
  assert.equal(first().summary,null);
  assert.match(taskFactsText(facts()),/迟到回执.*待核对/);
  q.control(a.id,0,'cancel');
  assert.match(taskFactsText(facts()),/已关闭.*迟到回执/);
  assert.doesNotMatch(taskFactsText(facts()),/已投递|too late/);
});

test('ambiguous delivery retains the verified report, even after closure',t=>{
  const {q,first,remember,claim,submit,facts}=fixture(t);
  const a=remember(job(1));
  claim(a);submit(a,'finish','already computed');
  q.reserveDelivery();q.settle(a.id,null);
  const j=first();
  assert.deepEqual([j.state,j.execution,j.delivery,j.summary],['unknown','reported','unknown','already computed']);
  q.control(a.id,0,'cancel');
  assert.match(taskFactsText(facts()),/已关闭.*已回报.*投递待核对/);
});

test('empty, corrupted or mismatched historical results cannot become verified summaries',t=>{
  const {q,first,remember,claim,submit}=fixture(t);
  const a=remember(job(1));
  claim(a);submit(a,'finish','original');
  q.reserveDelivery();q.settle(a.id,'receipt');
  for(const value of [null,'','{','{}','{"text":" "}','{"text":"tampered"}']){
    q.tx(()=>q.run('UPDATE jobs SET result=? WHERE id=?',value,a.id));
    const j=first();
    assert.equal(j.summary,null);
    assert.equal(j.verifiedReceipt,false);
    assert.equal(j.delivery,'sent');
  }
});

test('redaction precedes clipping and long reports are bounded by the shared setting',t=>{
  const {first,remember,claim,submit}=fixture(t);
  const a=remember(job(1,'server','check .env'));
  claim(a);submit(a,'finish','a'.repeat(env.facts.summaryChars)+' .ssh');
  assert.equal(first().goal,'内容已隐藏');
  assert.equal(first().summary,'内容已隐藏');
  const b=remember(job(2));
  claim(b);submit(b,'finish','测'.repeat(env.facts.detailChars+10));
  // Lists stay short. A numbered lookup is longer but still bounded and marked.
  assert.equal(Array.from(first().summary).length,env.facts.summaryChars);
  const detail=first({prefix:b.id}).summary;
  assert.ok(detail.startsWith('测'.repeat(env.facts.detailChars)));
  assert.match(detail,/已截断/);
});

test('a numbered lookup keeps the verified line breaks; lists and agent facts stay single-line',t=>{
  const {first,remember,claim,submit,facts}=fixture(t);
  const a=remember(job(1));
  claim(a);submit(a,'finish','第一段\r\n\r\n\r\n\r\n- 要点一  \n- 要点二\u2028尾');
  const detail=first({prefix:a.id}).summary;
  assert.equal(detail,'第一段\n\n- 要点一\n- 要点二尾');
  assert.match(taskFactsText(facts({prefix:a.id})),/摘要「\n│ 第一段\n│ \n│ - 要点一\n│ - 要点二尾\n」/);
  assert.doesNotMatch(first().summary,/\n/);
  const b=remember(job(2));
  claim(b);submit(b,'finish','password=abc\n第二行');
  assert.equal(first({prefix:b.id}).summary,'内容已隐藏');
});

test('a short ID is unique even against older tasks and excluded devices',t=>{
  const {facts,remember}=fixture(t);
  const prefix='0123456789abcdef';
  const a=remember({...job(1,'mac'),id:prefix+'0'.repeat(16)});
  const b=remember({...job(2),id:prefix+'1'.repeat(16)});
  for(const [query,task] of [[{limit:1},b],[{target:'mac'},a],[{target:'server'},b]]){
    const view=facts(query);
    const {shortId}=view.tasks[0].steps[0];
    assert.equal(shortId,task.id.slice(0,prefix.length+1));
    assert.ok(taskFactsText(view).includes(shortId));
    assert.equal(facts({prefix:shortId}).tasks[0].id,task.id);
  }
});

test('renewing a ready result only extends delivery and retains the original execution step',t=>{
  const {q,advance,first,remember,claim,submit,facts}=fixture(t);
  const a=remember(job(1));
  claim(a);submit(a,'finish','only one execution');
  advance(600001);q.sweep();
  q.control(a.id,0,'extend');
  const j=first();
  assert.deepEqual([j.step,j.reportStep,j.delivery],[1,0,'ready']);
  assert.match(taskFactsText(facts()),/第 1 步 · 设备已回报 · 第 2 步仅续期投递 · 待投递/);
  q.reserveDelivery();q.settle(a.id,'receipt');
  const text=taskFactsText(facts());
  assert.match(text,/第 1 步 · 设备已回报 · 第 2 步仅续期投递 · 已投递.*only one execution/);
  assert.doesNotMatch(text,/第 2 步 · 设备已回报/);
});

test('compact multi-task text omits reports and directs the owner to individual details',t=>{
  const {facts,remember,claim,submit}=fixture(t);
  for(let i=0;i<3;i++){
    const a=remember(job(i+1,'server','long goal '+String(i)+'例'.repeat(80)));
    claim(a);submit(a,'finish','report '+i+'测'.repeat(220));
  }
  const many=facts();
  const text=taskFactsText(many);
  assert.match(text,/任务 编号.*详情/);
  assert.doesNotMatch(text,/摘要|report|例{48}/);
  for(const {steps:[{shortId}]} of many.tasks){
    assert.ok(text.includes(shortId));
    assert.match(taskFactsText(facts({prefix:shortId})),/摘要「report/);
  }
});

test('today excludes older submissions without changing recent history',t=>{
  const {remember,facts,advance}=fixture(t);
  remember(job(51,'mac'));
  advance(86400000);
  remember(job(52,'mac'));
  assert.deepEqual(facts({target:'mac',today:true}).tasks.map(r=>r.id),[key(52)]);
  assert.equal(facts({target:'mac'}).tasks.length,2);
});
